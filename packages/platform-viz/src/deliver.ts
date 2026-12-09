/** Complete, independently verifiable delivery; a delivery is sealed only when acceptance passes, otherwise nothing is written. */
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { acceptPage, type AcceptanceRecord, type PairResult } from './accept.js';
import { buildModel, renderHtml } from './render.js';
import { pageBundle, pageDigest, stableStringify, type Bundle } from './spec.js';
import {
  allocateArtifactAttempt, artifactRoot, createArtifactExecution, createArtifactSession,
  publishArtifactAttempt, validateArtifactName, type ArtifactExecution,
} from './artifacts.js';

export interface DeliveryFile { name: string; sha256: string; bytes: number }
export interface DeliveryManifest {
  schemaVersion: 2;
  deliveryId: string;
  primaryPage: string;
  pageId: string;
  createdAt: string;
  specDigest: string;
  result: 'pass' | 'fail';
  files: DeliveryFile[];
  note: string;
}
export interface DeliveryContent {
  files: Array<{ name: string; content: Buffer }>;
  acceptance: AcceptanceRecord;
  digest: string;
}
export interface DeliveryOptions {
  primaryPage?: { name: string; content: string | Buffer };
  signal?: AbortSignal;
  execution?: ArtifactExecution;
  /** Trusted test instrumentation only; never expose to model arguments. No post-commit hook. */
  faultInjector?: (event: {
    phase: 'before-write' | 'after-write' | 'before-verify' | 'before-publish';
    staging: string;
    name?: string;
  }) => void | Promise<void>;
}
export interface SealedDelivery {
  directory: string;
  manifestPath: string;
  pagePath: string;
  manifest: DeliveryManifest;
}

export function deliveryContent(bundle: Bundle, pairs: PairResult[] = []): DeliveryContent {
  bundle = pageBundle(bundle);
  const acceptance = acceptPage(bundle, pairs);
  return {
    digest: pageDigest(bundle), acceptance,
    files: [
      { name: 'snapshot.json', content: Buffer.from(stableStringify(bundle), 'utf8') },
      { name: 'page.html', content: Buffer.from(renderHtml(buildModel(bundle)), 'utf8') },
      { name: 'acceptance.json', content: Buffer.from(JSON.stringify(acceptance, null, 2), 'utf8') },
    ],
  };
}
export function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export async function sealDelivery(
  root: string, bundle: Bundle, pairs: PairResult[] = [], createdAt = new Date().toISOString(),
  options: DeliveryOptions = {},
): Promise<SealedDelivery> {
  const { signal, faultInjector } = options;
  signal?.throwIfAborted();
  const content = deliveryContent(bundle, pairs);
  if (content.acceptance.result !== 'pass') {
    throw new Error('DELIVERY_ACCEPTANCE_REQUIRED');
  }
  let primaryPage = 'page.html';
  if (options.primaryPage) {
    primaryPage = options.primaryPage.name;
    validateArtifactName(primaryPage);
    if (!/\.html?$/i.test(primaryPage)) throw new Error('DELIVERY_PRIMARY_PAGE_INVALID');
    content.files[1] = { name: primaryPage, content: Buffer.from(options.primaryPage.content) };
  }
  const execution = options.execution ?? createArtifactExecution(createArtifactSession(root));
  if (artifactRoot(execution) !== resolve(root)) throw new Error('DELIVERY_ROOT_MISMATCH');
  const attempt = await allocateArtifactAttempt(execution, { signal });
  const manifest: DeliveryManifest = {
    schemaVersion: 2, deliveryId: attempt.deliveryId, primaryPage,
    pageId: content.acceptance.pageId, createdAt, specDigest: content.digest,
    result: content.acceptance.result,
    files: content.files.map((file) => ({ name: file.name, sha256: sha256(file.content), bytes: file.content.length })),
    note: '配置级验收；全部内容文件含实际主页面已封存。摘要不构成数字签名；不代表浏览器或业务验收。',
  };
  const checkpoint = async (phase: Parameters<NonNullable<DeliveryOptions['faultInjector']>>[0]['phase'], name?: string) => {
    signal?.throwIfAborted();
    await faultInjector?.({ phase, staging: attempt.staging, name });
    signal?.throwIfAborted();
  };
  const files = [...content.files, { name: 'manifest.json', content: Buffer.from(JSON.stringify(manifest, null, 2)) }];
  for (const file of files) {
    await checkpoint('before-write', file.name);
    await writeFile(resolve(attempt.staging, file.name), file.content, { flag: 'wx', mode: 0o600, signal });
    await checkpoint('after-write', file.name);
  }
  await checkpoint('before-verify');
  const verified = await verifyContents(attempt.staging, signal);
  if (stableStringify(verified) !== stableStringify(manifest)) throw new Error('DELIVERY_MANIFEST_MISMATCH');
  await checkpoint('before-publish');
  // No awaits between the last cancellation check and issuing rename in publishArtifactAttempt.
  // A cancellation during successful rename cannot undo a committed history entry.
  await publishArtifactAttempt(attempt, { signal });
  return {
    directory: attempt.directory, manifestPath: resolve(attempt.directory, 'manifest.json'),
    pagePath: resolve(attempt.directory, primaryPage), manifest,
  };
}

/**
 * Only published directories are consumable. Reject legacy, partial and tampered deliveries.
 * manifest.json describes every content file, excluding itself to avoid self-reference.
 * This is an integrity consistency check, not authentication: an attacker able to rewrite
 * both content and manifest can forge matching hashes. No concurrent hostile filesystem
 * writer is assumed; lstat/read is not a race-free no-follow capability on all platforms.
 */
export async function verifyDelivery(directory: string, options: { signal?: AbortSignal } = {}): Promise<DeliveryManifest> {
  options.signal?.throwIfAborted();
  if (basename(resolve(directory)) !== 'published') throw new Error('DELIVERY_NOT_PUBLISHED');
  return verifyContents(directory, options.signal);
}

async function verifyContents(directory: string, signal?: AbortSignal): Promise<DeliveryManifest> {
  signal?.throwIfAborted();
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error('DELIVERY_DIRECTORY_INVALID');
  const readRegular = async (name: string): Promise<Buffer> => {
    signal?.throwIfAborted();
    const path = resolve(directory, name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('DELIVERY_FILE_INVALID');
    return readFile(path, { signal });
  };
  const manifest: DeliveryManifest = JSON.parse((await readRegular('manifest.json')).toString('utf8'));
  if (!manifest || manifest.schemaVersion !== 2 || typeof manifest.deliveryId !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(manifest.deliveryId) || typeof manifest.pageId !== 'string' ||
      typeof manifest.createdAt !== 'string' || typeof manifest.note !== 'string' ||
      !/^[0-9a-f]{64}$/.test(manifest.specDigest) || !['pass', 'fail'].includes(manifest.result) ||
      !Array.isArray(manifest.files) || manifest.files.length !== 3) throw new Error('DELIVERY_MANIFEST_INVALID');
  validateArtifactName(manifest.primaryPage);
  if (!/\.html?$/i.test(manifest.primaryPage)) throw new Error('DELIVERY_PRIMARY_PAGE_INVALID');
  const names = new Set<string>();
  const bytes = new Map<string, Buffer>();
  for (const file of manifest.files) {
    if (!file || typeof file !== 'object') throw new Error('DELIVERY_MANIFEST_INVALID');
    validateArtifactName(file.name);
    if (names.has(file.name.toLowerCase()) || file.name.toLowerCase() === 'manifest.json' ||
        !Number.isSafeInteger(file.bytes) || file.bytes < 0 || !/^[0-9a-f]{64}$/.test(file.sha256)) {
      throw new Error('DELIVERY_MANIFEST_INVALID');
    }
    names.add(file.name.toLowerCase());
    const actual = await readRegular(file.name);
    if (actual.length !== file.bytes || sha256(actual) !== file.sha256) throw new Error('DELIVERY_DIGEST_MISMATCH');
    bytes.set(file.name, actual);
  }
  for (const name of ['snapshot.json', 'acceptance.json', manifest.primaryPage]) {
    if (!bytes.has(name)) throw new Error('DELIVERY_MANIFEST_INCOMPLETE');
  }
  const actualNames = (await readdir(directory)).sort();
  const expectedNames = ['manifest.json', ...bytes.keys()].sort();
  if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) throw new Error('DELIVERY_UNEXPECTED_FILES');
  const snapshot: Bundle = JSON.parse(bytes.get('snapshot.json')!.toString('utf8'));
  const acceptance: AcceptanceRecord = JSON.parse(bytes.get('acceptance.json')!.toString('utf8'));
  if (pageDigest(snapshot) !== manifest.specDigest || snapshot.layout.pageId !== manifest.pageId ||
      acceptance.specDigest !== manifest.specDigest || acceptance.pageId !== manifest.pageId ||
      acceptance.result !== manifest.result) throw new Error('DELIVERY_METADATA_MISMATCH');
  signal?.throwIfAborted();
  return manifest;
}
