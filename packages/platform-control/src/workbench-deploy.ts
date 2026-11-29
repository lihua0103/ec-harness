/** Parameterized native-workbench deployment assembly (T08).
 *
 *  Two shapes share one UI artifact and one control-plane service:
 *  - `local`: a single-owner process with explicit home/workspace/port; the operator principal is
 *    the local trust boundary.
 *  - `hosted`: one authoritative control-service process plus execution domains reached through an
 *    authenticated, Origin-checked entry. The entry proxies only allow-listed services and never
 *    accepts a user-supplied URL, so a browser cannot turn it into an open proxy.
 *
 *  This module validates and shapes the assembly inputs. It never writes credentials: providers are
 *  referenced only by the environment variable name their adapter reads.
 */
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { PlatformError } from './registry.js';

export type DeploymentMode = 'local' | 'hosted';

export interface LocalDeploymentDraft {
  mode: 'local';
  home: string;
  workspace: string;
  port: number;
}

export interface HostedDeploymentDraft {
  mode: 'hosted';
  /** One authoritative control-service origin; execution domains connect to it, not to each other. */
  controlUrl: string;
  /** Allowed browser origins (scheme + host + port); no wildcards. */
  allowedOrigins: string[];
  /** Execution domains reachable through the authenticated entry; each carries a stable id. */
  domains: Array<{ domainId: string; controlUrl: string }>;
  port: number;
}

export type DeploymentDraft = LocalDeploymentDraft | HostedDeploymentDraft;

export interface ValidatedDeployment {
  mode: DeploymentMode;
  port: number;
  /** Absolute local home/workspace for the local shape. */
  home?: string;
  workspace?: string;
  /** Hosted control origin and its allow-listed domains/origins. */
  controlUrl?: string;
  allowedOrigins?: string[];
  domains?: Array<{ domainId: string; controlUrl: string }>;
  /** Optional absolute path to the control execution/identity config (a non-secret JSON file).
   *  The native entry descriptor is NOT that config (F09): the starter passes this explicit path
   *  to the control service as `--deployment` instead of relying on an inherited environment. */
  controlDeployment?: string;
}

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const ORIGIN = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/;

const requirePort = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new PlatformError('DEPLOYMENT_INVALID', 'port');
  }
  return Number(value);
};
const requireAbsolute = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value.trim() || !isAbsolute(value)) {
    throw new PlatformError('DEPLOYMENT_INVALID', field);
  }
  return value;
};
const requireOrigin = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !ORIGIN.test(value)) throw new PlatformError('DEPLOYMENT_INVALID', field);
  return value;
};

/** A URL is never accepted with embedded credentials or a query string (they leak into logs). */
export function assertNoSecretInUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PlatformError('DEPLOYMENT_URL_INVALID', url);
  }
  if (parsed.username || parsed.password) throw new PlatformError('DEPLOYMENT_URL_HAS_CREDENTIALS');
  if (parsed.search) throw new PlatformError('DEPLOYMENT_URL_HAS_QUERY');
  return url;
}

/**
 * Validate a deployment draft.
 * Hosted mode refuses a domain that points at the browser or a non-http(s) scheme, and requires at
 * least one allow-listed origin so the entry cannot be driven by an arbitrary page.
 */
export function validateDeployment(draft: unknown): ValidatedDeployment {
  if (!draft || typeof draft !== 'object') throw new PlatformError('DEPLOYMENT_INVALID');
  const value = draft as Record<string, unknown>;
  const controlDeployment =
    value.controlDeployment === undefined
      ? undefined
      : requireAbsolute(value.controlDeployment, 'controlDeployment');
  if (value.mode === 'local') {
    return {
      mode: 'local',
      port: requirePort(value.port),
      home: requireAbsolute(value.home, 'home'),
      workspace: requireAbsolute(value.workspace, 'workspace'),
      ...(controlDeployment ? { controlDeployment } : {}),
    };
  }
  if (value.mode === 'hosted') {
    const controlUrl = assertNoSecretInUrl(requireOrigin(value.controlUrl, 'controlUrl'));
    if (!Array.isArray(value.allowedOrigins) || value.allowedOrigins.length === 0) {
      throw new PlatformError('DEPLOYMENT_INVALID', 'allowedOrigins');
    }
    const allowedOrigins = value.allowedOrigins.map((origin) => requireOrigin(origin, 'allowedOrigins'));
    if (new Set(allowedOrigins).size !== allowedOrigins.length) {
      throw new PlatformError('DEPLOYMENT_INVALID', 'duplicate origin');
    }
    if (!Array.isArray(value.domains) || value.domains.length === 0) {
      throw new PlatformError('DEPLOYMENT_INVALID', 'domains');
    }
    const seen = new Set<string>();
    const domains = value.domains.map((entry) => {
      const domain = entry as Record<string, unknown>;
      const domainId = domain.domainId;
      if (typeof domainId !== 'string' || !IDENTIFIER.test(domainId)) {
        throw new PlatformError('DEPLOYMENT_INVALID', 'domainId');
      }
      if (seen.has(domainId)) throw new PlatformError('DEPLOYMENT_INVALID', 'duplicate domainId');
      seen.add(domainId);
      return { domainId, controlUrl: assertNoSecretInUrl(requireOrigin(domain.controlUrl, 'domains.controlUrl')) };
    });
    return {
      mode: 'hosted',
      port: requirePort(value.port),
      controlUrl,
      allowedOrigins,
      domains,
      ...(controlDeployment ? { controlDeployment } : {}),
    };
  }
  throw new PlatformError('DEPLOYMENT_INVALID', 'mode');
}

/** Browser-facing origin allow-list decision used by the hosted entry. */
export function originAllowed(validated: ValidatedDeployment, origin: string | undefined): boolean {
  if (validated.mode !== 'hosted') return false;
  if (typeof origin !== 'string') return false;
  return validated.allowedOrigins?.includes(origin) === true;
}

// ── D26: candidate-freeze input list ──────────────────────────────────────────
/** One frozen component of the delivery candidate. Every value here is a version or a digest
 *  read from an authoritative server-side record — never a client-supplied claim, and never a
 *  credential. The manifest is recomputable: the same component facts yield byte-identical
 *  canonical JSON and the same manifestDigest, independent of when it was generated. */
export interface CandidateFreezeApp {
  appId: string;
  appVersion: string;
  releaseDigest: string;
  planDigest: string;
  runtimeBundleDigest: string;
  /** Present only on plan-contract v2 releases; absent is recorded as absent, not invented. */
  descriptorDigest?: string;
  /** The release approval bound to this exact digest (null when none was recorded). */
  approval: {
    state: string;
    revision: number;
    approvedBy: string;
    approvedAt: string;
    releaseDigest: string;
    expiresAt?: string;
  } | null;
  /** Knowledge plugin whose release pointer this app binds at run creation (null = not applicable). */
  knowledgePluginId: string | null;
  capabilities: Array<{
    capabilityId: string;
    version: string;
    pluginId: string;
    pluginVersion: string;
    artifactDigest: string;
    protocolVersion: string;
    inputSchemaVersion: string;
    outputSchemaVersion: string;
  }>;
}
/** The per-app default release pointer: which version NEW Work routes through. Recorded at app
 *  level because one app may carry several ACTIVE versions with a single pointer. */
export interface CandidateFreezeDefault {
  appId: string;
  appVersion: string;
  revision: number;
}
export interface CandidateFreezeModelEntry {
  selectionId: string;
  provider: string;
  model: string;
  adapter: string;
  adapterVersion?: string;
  enabled: boolean;
  verification: string;
}
export interface CandidateFreezeKnowledgePointer {
  pluginId: string;
  releaseId: string;
  version: number;
  manifestDigest: string;
}
export interface CandidateFreezeInput {
  /** ACTIVE releases the candidate would ship, sorted by (appId, appVersion). */
  apps: CandidateFreezeApp[];
  /** Per-app default release pointers (which version new Work routes through). */
  defaults: CandidateFreezeDefault[];
  /** The verified model catalog snapshot, or null when the deployment registered none. */
  models: {
    catalogId: string;
    catalogDigest: string;
    runtimeBundleDigest: string;
    defaultSelectionId?: string;
    entries: CandidateFreezeModelEntry[];
  } | null;
  /** Current knowledge release pointers for the plugins the apps bind; absent/unreachable named. */
  knowledge: {
    configured: boolean;
    pointers: CandidateFreezeKnowledgePointer[];
    absent: string[];
    unavailable: string[];
    note?: string;
  };
  /** Releases deliberately outside the candidate (named, counted — not silently dropped). */
  excluded: { revokedReleases: number; note: string };
}
export interface CandidateFreezeManifest extends CandidateFreezeInput {
  schemaVersion: 'candidate-freeze/v1';
  /** Digest over the component facts ONLY (apps/models/knowledge/excluded), not over this
   *  stamp — two generations from the same state produce the same manifestDigest. */
  manifestDigest: string;
  /** The exact bytes the digest is taken over; a verifier hashes this string and compares. */
  canonicalJson: string;
  generatedAt: string;
  /** What the digest covers and what it deliberately does not (credentials, timestamps). */
  digestCovers: string;
}

const CF_DIGEST = /^[a-f0-9]{64}$/;
const CF_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
/** Credential-shaped keys are refused outright: the freeze list is an input to release records
 *  that are copied, archived and shared with QA, so a secret must never reach it by accident. */
const CF_SECRET_KEY = /(secret|password|passwd|token|credential|bearer|authorization|api[_-]?key|private[_-]?key)/i;

function cfCanonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(cfCanonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${cfCanonical(record[key])}`)
      .join(',')}}`;
  }
  throw new PlatformError('CANDIDATE_FREEZE_INVALID', 'non-json value');
}
function cfAssertNoSecrets(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => cfAssertNoSecrets(item, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (CF_SECRET_KEY.test(key)) throw new PlatformError('CANDIDATE_FREEZE_SECRET_LEAK', `${path}.${key}`);
    cfAssertNoSecrets(item, `${path}.${key}`);
  }
}
const cfDigest = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !CF_DIGEST.test(value)) {
    throw new PlatformError('CANDIDATE_FREEZE_INVALID', field);
  }
  return value;
};
const cfIdentifier = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !CF_IDENTIFIER.test(value)) {
    throw new PlatformError('CANDIDATE_FREEZE_INVALID', field);
  }
  return value;
};
const cfString = (value: unknown, field: string, max = 200): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new PlatformError('CANDIDATE_FREEZE_INVALID', field);
  }
  return value;
};
/** Deterministic code-unit ordering — never locale-dependent, so two hosts agree byte for byte. */
const cfCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Build the candidate-freeze input list (D26): the component versions and digests D30/D32 freeze
 * an RC from. Inputs are validated as identifiers/digests, sorted deterministically, scanned for
 * credential-shaped keys, and hashed with the project's canonical JSON. Generation time is kept
 * OUT of the digest so a re-run against unchanged records recomputes the exact same digest.
 */
export function buildCandidateFreezeManifest(
  input: CandidateFreezeInput,
  options: { generatedAt?: string } = {},
): CandidateFreezeManifest {
  if (!input || typeof input !== 'object') throw new PlatformError('CANDIDATE_FREEZE_INVALID', 'input');
  // Scan the RAW input too: a caller-injected credential field would otherwise be dropped during
  // the field-by-field rebuild below and escape notice — it must be refused, and seen.
  cfAssertNoSecrets(input, 'input');
  if (!Array.isArray(input.apps)) throw new PlatformError('CANDIDATE_FREEZE_INVALID', 'apps');
  const apps = input.apps.map((app, index) => {
    if (!app || typeof app !== 'object') throw new PlatformError('CANDIDATE_FREEZE_INVALID', `apps[${index}]`);
    return {
      appId: cfIdentifier(app.appId, `apps[${index}].appId`),
      appVersion: cfIdentifier(app.appVersion, `apps[${index}].appVersion`),
      releaseDigest: cfDigest(app.releaseDigest, `apps[${index}].releaseDigest`),
      planDigest: cfDigest(app.planDigest, `apps[${index}].planDigest`),
      runtimeBundleDigest: cfDigest(app.runtimeBundleDigest, `apps[${index}].runtimeBundleDigest`),
      ...(app.descriptorDigest !== undefined
        ? { descriptorDigest: cfDigest(app.descriptorDigest, `apps[${index}].descriptorDigest`) }
        : {}),
      approval: app.approval === null
        ? null
        : {
            state: cfString(app.approval.state, `apps[${index}].approval.state`),
            revision: app.approval.revision,
            approvedBy: cfString(app.approval.approvedBy, `apps[${index}].approval.approvedBy`),
            approvedAt: cfString(app.approval.approvedAt, `apps[${index}].approval.approvedAt`),
            releaseDigest: cfDigest(app.approval.releaseDigest, `apps[${index}].approval.releaseDigest`),
            ...(app.approval.expiresAt !== undefined ? { expiresAt: app.approval.expiresAt } : {}),
          },
      knowledgePluginId: app.knowledgePluginId === null
        ? null
        : cfIdentifier(app.knowledgePluginId, `apps[${index}].knowledgePluginId`),
      capabilities: app.capabilities.map((capability, capIndex) => ({
        capabilityId: cfIdentifier(capability.capabilityId, `apps[${index}].capabilities[${capIndex}].capabilityId`),
        version: cfString(capability.version, `apps[${index}].capabilities[${capIndex}].version`),
        pluginId: cfIdentifier(capability.pluginId, `apps[${index}].capabilities[${capIndex}].pluginId`),
        pluginVersion: cfString(capability.pluginVersion, `apps[${index}].capabilities[${capIndex}].pluginVersion`),
        artifactDigest: cfDigest(capability.artifactDigest, `apps[${index}].capabilities[${capIndex}].artifactDigest`),
        protocolVersion: cfString(capability.protocolVersion, `apps[${index}].capabilities[${capIndex}].protocolVersion`),
        inputSchemaVersion: cfString(capability.inputSchemaVersion, `apps[${index}].capabilities[${capIndex}].inputSchemaVersion`),
        outputSchemaVersion: cfString(capability.outputSchemaVersion, `apps[${index}].capabilities[${capIndex}].outputSchemaVersion`),
      })).sort((a, b) => cfCompare(a.capabilityId, b.capabilityId) || cfCompare(a.version, b.version)),
    } satisfies CandidateFreezeApp;
  }).sort((a, b) => cfCompare(a.appId, b.appId) || cfCompare(a.appVersion, b.appVersion));
  const models = input.models === null
    ? null
    : {
        catalogId: cfIdentifier(input.models.catalogId, 'models.catalogId'),
        catalogDigest: cfDigest(input.models.catalogDigest, 'models.catalogDigest'),
        runtimeBundleDigest: cfDigest(input.models.runtimeBundleDigest, 'models.runtimeBundleDigest'),
        ...(input.models.defaultSelectionId !== undefined
          ? { defaultSelectionId: cfIdentifier(input.models.defaultSelectionId, 'models.defaultSelectionId') }
          : {}),
        entries: input.models.entries.map((entry, index) => ({
          selectionId: cfIdentifier(entry.selectionId, `models.entries[${index}].selectionId`),
          provider: cfString(entry.provider, `models.entries[${index}].provider`),
          model: cfString(entry.model, `models.entries[${index}].model`),
          adapter: cfString(entry.adapter, `models.entries[${index}].adapter`),
          ...(entry.adapterVersion !== undefined ? { adapterVersion: entry.adapterVersion } : {}),
          enabled: entry.enabled === true,
          verification: cfString(entry.verification, `models.entries[${index}].verification`),
        })).sort((a, b) => cfCompare(a.selectionId, b.selectionId)),
      };
  const pointers = input.knowledge.pointers.map((pointer, index) => ({
    pluginId: cfIdentifier(pointer.pluginId, `knowledge.pointers[${index}].pluginId`),
    releaseId: cfString(pointer.releaseId, `knowledge.pointers[${index}].releaseId`),
    version: Number.isSafeInteger(pointer.version) && pointer.version >= 1
      ? pointer.version
      : (() => { throw new PlatformError('CANDIDATE_FREEZE_INVALID', `knowledge.pointers[${index}].version`); })(),
    manifestDigest: cfDigest(pointer.manifestDigest, `knowledge.pointers[${index}].manifestDigest`),
  })).sort((a, b) => cfCompare(a.pluginId, b.pluginId));
  const defaults = input.defaults.map((entry, index) => ({
    appId: cfIdentifier(entry.appId, `defaults[${index}].appId`),
    appVersion: cfIdentifier(entry.appVersion, `defaults[${index}].appVersion`),
    revision: Number.isSafeInteger(entry.revision) && entry.revision >= 1
      ? entry.revision
      : (() => { throw new PlatformError('CANDIDATE_FREEZE_INVALID', `defaults[${index}].revision`); })(),
  })).sort((a, b) => cfCompare(a.appId, b.appId));
  const components = {
    apps,
    defaults,
    models,
    knowledge: {
      configured: input.knowledge.configured === true,
      pointers,
      absent: [...input.knowledge.absent].sort(cfCompare),
      unavailable: [...input.knowledge.unavailable].sort(cfCompare),
      ...(input.knowledge.note !== undefined ? { note: input.knowledge.note } : {}),
    },
    excluded: {
      revokedReleases: Number.isSafeInteger(input.excluded.revokedReleases) ? input.excluded.revokedReleases : 0,
      note: String(input.excluded.note ?? ''),
    },
  };
  cfAssertNoSecrets(components, 'candidate');
  const canonicalJson = cfCanonical(components);
  const manifestDigest = createHash('sha256').update(canonicalJson).digest('hex');
  return {
    schemaVersion: 'candidate-freeze/v1',
    ...components,
    manifestDigest,
    canonicalJson,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    digestCovers: '仅 components（apps/models/knowledge/excluded）。不含生成时间戳、凭据、运行输入或正文。',
  };
}
