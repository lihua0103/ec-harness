/** F01/F02：产物名称必须是封存路径本身（拒绝别名），批次要么整体提交要么整体不留下文件，
 *  既有封存文件永不覆盖，登记失败只清理本批新建的文件。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  type RunExecutor,
  type RunOutcome,
} from '../src/service.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:artifact-seal', kind: 'operator' };
const serviceActor: Principal = { actorId: 'service:supervisor', kind: 'service' };

class OutcomeExecutor implements RunExecutor {
  readonly kind = 'outcome';
  constructor(private readonly outcome: RunOutcome) {}
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    return {
      launchId: input.launchId ?? 'launch-outcome',
      fencingToken: input.fencingToken ?? 1,
      outcome: Promise.resolve(this.outcome),
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const waitForTerminal = async (service: PlatformControlService, runId: string): Promise<void> => {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(service.getRun(runId, operator).snapshot.state)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('run did not reach a terminal state');
};

const digestOf = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

/** Dispatch one outcome with the given artifact declarations and return the terminal run. */
const runWith = async (
  root: string,
  artifacts: RunOutcome['artifacts'],
  beforeDispatch?: (runId: string) => Promise<void>,
) => {
  const executor = new OutcomeExecutor({
    status: 'succeeded',
    exitProven: true,
    cleanedUp: true,
    descendantsDone: true,
    consumedThrough: 1,
    finishReason: 'completed',
    finalResponse: 'done',
    artifacts,
  });
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor, undefined, { requireArtifacts: true });
  try {
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', { synthetic: true }, operator);
    if (beforeDispatch) await beforeDispatch(run.runId);
    await service.dispatchRun(run.runId, run.snapshot.revision, serviceActor);
    await waitForTerminal(service, run.runId);
    return { service, run: service.getRun(run.runId, operator) };
  } catch (error) {
    service.close();
    throw error;
  }
};

const sealFiles = async (root: string): Promise<string[]> => {
  try {
    return (await readdir(join(root, 'artifacts'))).filter((name) => !name.startsWith('.staging-'));
  } catch {
    return [];
  }
};

test('F01: non-canonical names (empty / dot / trailing segments, device names) never seal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifact-alias-'));
  try {
    for (const name of ['a/./b.txt', 'a//b.txt', 'a/b/', '/a/b.txt', 'a\\b.txt', 'CON.txt', 'a/b.']) {
      const { service, run } = await runWith(root, [
        { name, digest: 'a'.repeat(64), bytes: 1, sourcePath: join(root, 'missing.txt') },
      ]);
      try {
        assert.equal(run.snapshot.state, 'FAILED', name);
        assert.match(run.snapshot.reason ?? '', /RUN_ARTIFACTS_INVALID/, name);
        assert.equal(service.artifacts(run.runId, operator).length, 0, `${name}: nothing registered`);
        assert.deepEqual(await sealFiles(root), [], `${name}: no seal directory left behind`);
      } finally {
        service.close();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('F01: two spellings of one case-insensitive target are a duplicate, not two artifacts', {
  skip: !['win32', 'darwin'].includes(process.platform),
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifact-case-'));
  try {
    const source = join(root, 'out.txt');
    const bytes = Buffer.from('synthetic');
    await writeFile(source, bytes);
    const { service, run } = await runWith(root, [
      { name: 'Out.txt', digest: digestOf(bytes), bytes: bytes.byteLength, sourcePath: source },
      { name: 'out.txt', digest: digestOf(bytes), bytes: bytes.byteLength, sourcePath: source },
    ]);
    try {
      assert.equal(run.snapshot.state, 'FAILED');
      assert.match(run.snapshot.reason ?? '', /RUN_ARTIFACTS_INVALID/);
      assert.equal(service.artifacts(run.runId, operator).length, 0);
      assert.deepEqual(await sealFiles(root), []);
    } finally {
      service.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('F02: a digest failure on the second artifact leaves no first artifact and no staging debris', async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifact-batch-'));
  try {
    const good = join(root, 'good.txt');
    const bad = join(root, 'bad.txt');
    await writeFile(good, 'good bytes');
    await writeFile(bad, 'bad bytes');
    const goodBytes = Buffer.from('good bytes');
    const { service, run } = await runWith(root, [
      { name: 'good.txt', digest: digestOf(goodBytes), bytes: goodBytes.byteLength, sourcePath: good },
      { name: 'bad.txt', digest: 'a'.repeat(64), bytes: 9, sourcePath: bad },
    ]);
    try {
      assert.equal(run.snapshot.state, 'FAILED');
      assert.match(run.snapshot.reason ?? '', /RUN_ARTIFACT_DIGEST_MISMATCH/);
      assert.equal(service.artifacts(run.runId, operator).length, 0);
      assert.deepEqual(await sealFiles(root), [], 'the verified first artifact was not committed');
    } finally {
      service.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('F02: an existing sealed file is never overwritten; the batch is rolled back around it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifact-overwrite-'));
  try {
    const first = join(root, 'first.txt');
    const second = join(root, 'second.txt');
    const firstBytes = Buffer.from('first bytes');
    const secondBytes = Buffer.from('second bytes');
    await writeFile(first, firstBytes);
    await writeFile(second, secondBytes);
    const { service, run } = await runWith(
      root,
      [
        { name: 'first.txt', digest: digestOf(firstBytes), bytes: firstBytes.byteLength, sourcePath: first },
        { name: 'second.txt', digest: digestOf(secondBytes), bytes: secondBytes.byteLength, sourcePath: second },
      ],
      async (runId) => {
        // A pre-existing sealed file (e.g. a retried settlement) must not be replaced.
        await mkdir(join(root, 'artifacts', runId), { recursive: true });
        await writeFile(join(root, 'artifacts', runId, 'second.txt'), 'original sealed content');
      },
    );
    try {
      assert.equal(run.snapshot.state, 'FAILED');
      assert.match(run.snapshot.reason ?? '', /RUN_ARTIFACT_CONFLICT/);
      assert.equal(service.artifacts(run.runId, operator).length, 0, 'no partial registration');
      assert.equal(
        await readFile(join(root, 'artifacts', run.runId, 'second.txt'), 'utf8'),
        'original sealed content',
        'the existing artifact is untouched',
      );
      await assert.rejects(readFile(join(root, 'artifacts', run.runId, 'first.txt')), 'the batch-created file was removed');
    } finally {
      service.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
