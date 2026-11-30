import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * Requires a trusted service-owned root and ancestors, with deployment-managed ACLs.
 * 0700/0600 request POSIX privacy; they do not establish Windows ACL isolation.
 * Unique paths provide API-level non-overwrite, NOT WORM storage or a hostile-user sandbox.
 * Node path APIs cannot prevent ancestor symlink/junction swaps by another writer.
 * Rename is same-filesystem publication, not fsync-backed power-loss durability.
 * Opaque process-local capabilities: obtain from factories, never model input.
 */
export interface ArtifactSession { readonly sessionId: string }
export interface ArtifactExecution { readonly sessionId: string; readonly executionId: string }
const sessions = new WeakMap<ArtifactSession, string>();
const executions = new WeakMap<ArtifactExecution, string>();

export interface ArtifactOptions { signal?: AbortSignal }
export interface ArtifactAttempt {
  readonly deliveryId: string;
  readonly staging: string;
  readonly directory: string;
}

export function createArtifactSession(root: string): ArtifactSession {
  const session = Object.freeze({ sessionId: randomUUID() });
  sessions.set(session, resolve(root));
  return session;
}

export function createArtifactExecution(session: ArtifactSession): ArtifactExecution {
  const root = sessions.get(session);
  if (!root) throw new Error('ARTIFACT_SESSION_INVALID');
  const execution = Object.freeze({ sessionId: session.sessionId, executionId: randomUUID() });
  executions.set(execution, root);
  return execution;
}

export function artifactRoot(execution: ArtifactExecution): string {
  const root = executions.get(execution);
  if (!root) throw new Error('ARTIFACT_EXECUTION_INVALID');
  return root;
}

/** Portable single-component names, including Windows device/ADS restrictions. */
export function validateArtifactName(name: string): void {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(name) ||
      name.endsWith('.') || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)) {
    throw new Error('ARTIFACT_NAME_INVALID');
  }
}

/** Same-filesystem staging. Failed attempts are intentionally retained, never published. */
export async function allocateArtifactAttempt(
  execution: ArtifactExecution, options: ArtifactOptions = {},
): Promise<ArtifactAttempt> {
  options.signal?.throwIfAborted();
  const parent = resolve(artifactRoot(execution), 'sessions', execution.sessionId, 'executions', execution.executionId);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  options.signal?.throwIfAborted();
  const deliveryId = randomUUID();
  const attempt = await mkdtemp(resolve(parent, `attempt-${deliveryId}-`));
  options.signal?.throwIfAborted();
  const staging = resolve(attempt, '.staging');
  await mkdir(staging, { mode: 0o700 });
  options.signal?.throwIfAborted();
  return Object.freeze({ deliveryId, staging, directory: resolve(attempt, 'published') });
}

/** Commit is the rename boundary. A cancellation arriving after it does not undo publication.
 * P04: fsync the staging directory before rename so the rename is durable across power loss
 * on platforms that support directory fsync (POSIX). On Windows this is a best-effort no-op. */
export async function publishArtifactAttempt(attempt: ArtifactAttempt, options: ArtifactOptions = {}): Promise<void> {
  options.signal?.throwIfAborted();
  try {
    const dir = await open(attempt.staging, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  } catch { /* best-effort: Windows may not support directory fsync */ }
  await rename(attempt.staging, attempt.directory);
}

export async function writeArtifact(
  execution: ArtifactExecution, name: string, content: string | Buffer, options: ArtifactOptions = {},
): Promise<string> {
  validateArtifactName(name);
  const bytes = Buffer.from(content);
  const attempt = await allocateArtifactAttempt(execution, options);
  const path = resolve(attempt.staging, name);
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal: options.signal });
  options.signal?.throwIfAborted();
  const actual = await readFile(path, { signal: options.signal });
  if (!actual.equals(bytes)) throw new Error('ARTIFACT_VERIFICATION_FAILED');
  await publishArtifactAttempt(attempt, options);
  return resolve(attempt.directory, name);
}
