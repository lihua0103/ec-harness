#!/usr/bin/env node
/** Child worker runner.
 *
 *  Runs one platform job in a dedicated Node process and speaks the NDJSON protocol documented in
 *  `src/child-worker.ts`. It is intentionally small: the control plane owns lifecycle, artifacts
 *  and supervision; this process only hosts the locked DSH SDK harness.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const jobPath = process.argv[2];
if (!jobPath) {
  process.stderr.write('WORKER_JOB_MISSING\n');
  process.exit(2);
}

const out = (message) => {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } catch {
    // The parent closed the pipe; the process is being torn down.
  }
};

const job = JSON.parse(await readFile(jobPath, 'utf8'));

// EL-07/J6（CR04）：child 执行前核验父侧同代绑定的真实字节——封套、封套封印、补丁/overlay/依赖锁、
// deployment 指针字节与同代 release 入口。不信任 job 自报字段，也不在运行时沿指针漂移读取新代；
// 任何缺失或不一致都在加载 SDK / 启动 harness 之前以非零退出拒绝（fail-closed）。
const HEX64 = /^[a-f0-9]{64}$/;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const rejectBinding = (code, detail) => {
  const message = `${code}:${detail}`;
  out({ type: 'error', error: message });
  process.stderr.write(`${message}\n`);
  process.exit(4);
};
const digestMap = (value) => {
  const map = new Map();
  if (!Array.isArray(value)) return map;
  for (const item of value) {
    if (isRecord(item) && typeof item.id === 'string' && typeof item.digest === 'string' && HEX64.test(item.digest)) {
      map.set(item.id, item.digest);
    }
  }
  return map;
};
const readPinned = async (file, digest, label) => {
  if (typeof file !== 'string' || !isAbsolute(file)) return rejectBinding('WORKER_RELEASE_BINDING_INVALID', `${label}:path`);
  let bytes;
  try {
    bytes = await readFile(file);
  } catch {
    return rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', `${label}:unreadable`);
  }
  if (sha256(bytes) !== digest) return rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', `${label}:digest`);
  return bytes;
};
const verifyReleaseBinding = async (candidate) => {
  const binding = candidate.releaseBinding;
  if (candidate.deploymentPath !== undefined && binding === undefined) {
    rejectBinding('WORKER_RELEASE_BINDING_MISSING', 'deploymentPath 已声明但缺少父侧核验绑定（拒绝跳过封套核验）');
  }
  if (binding === undefined) return;
  if (!isRecord(binding) || binding.verifiedBy !== 'assertWorkerReleaseEnvelope'
      || typeof candidate.runId !== 'string' || binding.runId !== candidate.runId
      || typeof binding.launchId !== 'string' || !binding.launchId
      || binding.appId !== candidate.appId || binding.appVersion !== candidate.appVersion
      || typeof binding.runtimeBundleDigest !== 'string' || !HEX64.test(binding.runtimeBundleDigest)
      || typeof binding.envelopePath !== 'string' || !isAbsolute(binding.envelopePath)
      || typeof binding.envelopeDigest !== 'string' || !HEX64.test(binding.envelopeDigest)
      || typeof binding.sourceDigest !== 'string' || !HEX64.test(binding.sourceDigest)
      || typeof binding.effectiveDigest !== 'string' || !HEX64.test(binding.effectiveDigest)
      || !isRecord(binding.patchPaths) || !isRecord(binding.overlayPaths)) {
    rejectBinding('WORKER_RELEASE_BINDING_INVALID', 'shape');
  }
  const envelopeBytes = await readPinned(binding.envelopePath, binding.envelopeDigest, 'envelope');
  let envelope;
  try {
    envelope = JSON.parse(envelopeBytes.toString('utf8'));
  } catch {
    return rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', 'envelope:json');
  }
  if (!isRecord(envelope) || !isRecord(envelope.source) || !isRecord(envelope.effective)
      || envelope.source.digest !== binding.sourceDigest
      || envelope.effective.digest !== binding.effectiveDigest
      || envelope.effective.runtimeBundleDigest !== binding.runtimeBundleDigest) {
    rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', 'envelope:sealed');
  }
  const sealedPatches = digestMap(envelope.effective.patches);
  const declaredPatchIds = Object.keys(binding.patchPaths);
  if (sealedPatches.size !== declaredPatchIds.length || declaredPatchIds.some((id) => !sealedPatches.has(id))) {
    rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', 'envelope:patches');
  }
  for (const id of declaredPatchIds) {
    await readPinned(binding.patchPaths[id], sealedPatches.get(id), `patch:${id}`);
  }
  const sealedOverlays = digestMap(envelope.effective.overlays);
  const declaredOverlayIds = Object.keys(binding.overlayPaths);
  if (sealedOverlays.size !== declaredOverlayIds.length || declaredOverlayIds.some((id) => !sealedOverlays.has(id))) {
    rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', 'envelope:overlays');
  }
  for (const id of declaredOverlayIds) {
    await readPinned(binding.overlayPaths[id], sealedOverlays.get(id), `overlay:${id}`);
  }
  const lock = isRecord(envelope.effective.dependencies) && isRecord(envelope.effective.dependencies.lock)
    ? envelope.effective.dependencies.lock
    : null;
  if (lock === null) {
    if (binding.dependenciesLockPath !== undefined) rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', 'envelope:dependenciesLock');
  } else {
    if (typeof binding.dependenciesLockPath !== 'string' || typeof lock.digest !== 'string') {
      rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', 'envelope:dependenciesLock');
    }
    await readPinned(binding.dependenciesLockPath, lock.digest, 'dependenciesLock');
  }
  if (binding.deploymentPath === undefined) {
    if (binding.deploymentDigest !== undefined || binding.entryPath !== undefined) {
      rejectBinding('WORKER_RELEASE_BINDING_INVALID', 'deploymentPartial');
    }
    return;
  }
  if (typeof binding.deploymentPath !== 'string' || !isAbsolute(binding.deploymentPath)
      || typeof binding.deploymentDigest !== 'string' || !HEX64.test(binding.deploymentDigest)
      || typeof binding.entryPath !== 'string' || !isAbsolute(binding.entryPath)
      || typeof binding.entryRelativePath !== 'string'
      || typeof binding.entryDigest !== 'string' || !HEX64.test(binding.entryDigest)) {
    rejectBinding('WORKER_RELEASE_BINDING_INVALID', 'deployment');
  }
  const deploymentBytes = await readPinned(binding.deploymentPath, binding.deploymentDigest, 'deployment');
  let deployment;
  try {
    deployment = JSON.parse(deploymentBytes.toString('utf8'));
  } catch {
    return rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', 'deployment:json');
  }
  const worker = isRecord(deployment) && isRecord(deployment.config) && isRecord(deployment.config.worker)
    ? deployment.config.worker
    : undefined;
  const declaredEnvelope = worker && isRecord(worker.releaseEnvelope) ? worker.releaseEnvelope : undefined;
  if (!declaredEnvelope || declaredEnvelope.path !== binding.envelopePath) {
    rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', 'deployment:envelopePath');
  }
  const root = dirname(resolve(binding.deploymentPath));
  const entryResolved = resolve(root, binding.entryRelativePath);
  const rel = relative(root, entryResolved);
  if (rel.startsWith('..') || isAbsolute(rel) || entryResolved !== resolve(binding.entryPath)) {
    rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', 'deployment:entryPath');
  }
  if (dirname(resolve(binding.entryPath)) !== dirname(resolve(binding.envelopePath))) {
    rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', 'deployment:generation');
  }
  const listed = Array.isArray(deployment.applications)
    && deployment.applications.some((item) => typeof item === 'string' && resolve(root, item) === resolve(binding.entryPath));
  if (!listed) rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', 'deployment:entryUnlisted');
  const entryBytes = await readPinned(binding.entryPath, binding.entryDigest, 'entry');
  let entry;
  try {
    entry = JSON.parse(entryBytes.toString('utf8'));
  } catch {
    return rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', 'entry:json');
  }
  const descriptor = isRecord(entry) && isRecord(entry.descriptor) ? entry.descriptor : undefined;
  if (!descriptor || descriptor.appId !== binding.appId || descriptor.version !== binding.appVersion) {
    rejectBinding('WORKER_RELEASE_BINDING_MISMATCH', 'entry:descriptor');
  }
};
await verifyReleaseBinding(job);
const abort = new AbortController();
const pendingAnswers = new Map();

createInterface({ input: process.stdin }).on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.type === 'cancel') {
    abort.abort();
    for (const resolve of pendingAnswers.values()) resolve({ cancelled: true });
    pendingAnswers.clear();
    return;
  }
  if (message.type === 'answer' && typeof message.requestId === 'string') {
    const resolve = pendingAnswers.get(message.requestId);
    if (resolve) {
      pendingAnswers.delete(message.requestId);
      resolve(message.result ?? { cancelled: true });
    }
  }
});

let sdk;
try {
  sdk = await import('@deepseek-ai/dsh-sdk-client');
} catch {
  out({ type: 'error', error: 'WORKER_SDK_UNAVAILABLE' });
  process.exit(3);
}

const askParent = (request, context) =>
  new Promise((resolve) => {
    if (context?.signal?.aborted) {
      resolve({ cancelled: true });
      return;
    }
    pendingAnswers.set(request.requestId, resolve);
    out({ type: 'question', request });
    context?.signal?.addEventListener('abort', () => {
      if (!pendingAnswers.has(request.requestId)) return;
      pendingAnswers.delete(request.requestId);
      resolve({ cancelled: true });
    }, { once: true });
  });

let failed = false;
let harness;
try {
  harness = new sdk.DeepSeekHarness({
    ...job.harness,
    cwd: job.cwd,
    onUserQuestion: askParent,
  });
  const result = await harness.run(job.prompt, {
    signal: abort.signal,
    onNotification: (notification) => out({ type: 'notification', notification }),
  });
  out({
    type: 'result',
    result: {
      sessionId: result.sessionId,
      finalResponse: result.finalResponse,
      ...(result.finishReason !== undefined ? { finishReason: result.finishReason } : {}),
      ...(result.events !== undefined ? { events: result.events } : {}),
    },
  });
} catch (error) {
  if (!abort.signal.aborted) {
    failed = true;
    out({ type: 'error', error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) });
  }
} finally {
  try { await harness?.close() } catch (error) {
    failed = true;
    out({ type: 'error', error: `WORKER_CLOSE_FAILED:${error instanceof Error ? error.message : String(error)}` });
  }
}
process.exit(failed ? 1 : 0);