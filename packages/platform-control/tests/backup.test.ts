import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { PlatformControlService } from '../src/service.js';
import { authorizeOpsReplay, backupControlStore, restoreBackup, verifyBackup, type OpsReplayAudit } from '../src/backup.js';
import { PlatformError } from '../src/registry.js';
import { AuthorizationError, LocalOperatorPolicy, type Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:backup', kind: 'operator' };

test('a backup verifies and restores the exact run history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-backup-'));
  try {
    const storePath = join(root, 'control.sqlite');
    const artifactsRoot = join(root, 'artifacts');
    await mkdir(artifactsRoot, { recursive: true });
    await writeFile(join(artifactsRoot, 'sealed.txt'), 'sealed bytes');

    const service = new PlatformControlService(storePath);
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const project = service.createProject({ name: '备份项目' }, operator);
    const work = service.createWork(
      { projectId: project.projectId, appId: 'listing', appVersion: '1.0.0', title: '备份工作' },
      operator,
    );
    const run = service.createWorkRun(work.workId, { goal: 'restore me' }, operator);
    service.close();

    const backupDir = join(root, 'backup');
    const backup = await backupControlStore({ storePath, artifactsRoot, outDir: backupDir });
    assert.match(backup.manifest.store.digest, /^[a-f0-9]{64}$/);
    assert.equal(backup.manifest.artifacts?.files, 1);

    const verified = await verifyBackup(backupDir);
    assert.deepEqual(verified.problems, []);
    assert.equal(verified.ok, true);

    const restoredPath = join(root, 'restored', 'control.sqlite');
    await restoreBackup({
      backupDir,
      targetStorePath: restoredPath,
      targetArtifactsRoot: join(root, 'restored', 'artifacts'),
    });
    assert.equal(await readFile(join(root, 'restored', 'artifacts', 'sealed.txt'), 'utf8'), 'sealed bytes');

    const reopened = new PlatformControlService(restoredPath);
    try {
      const restoredRun = reopened.getRun(run.runId, operator);
      assert.equal(restoredRun.snapshot.state, 'QUEUED');
      assert.equal(restoredRun.workId, work.workId);
      assert.equal(reopened.listWorks(undefined, 0, 10, operator).total, 1);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a tampered artifact fails backup verification and blocks restore', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-backup-tamper-'));
  try {
    const storePath = join(root, 'control.sqlite');
    const artifactsRoot = join(root, 'artifacts');
    await mkdir(artifactsRoot, { recursive: true });
    await writeFile(join(artifactsRoot, 'sealed.txt'), 'original');
    const service = new PlatformControlService(storePath);
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    service.close();

    const backupDir = join(root, 'backup');
    await backupControlStore({ storePath, artifactsRoot, outDir: backupDir });
    await writeFile(join(backupDir, 'artifacts', 'sealed.txt'), 'tampered');

    const verified = await verifyBackup(backupDir);
    assert.equal(verified.ok, false);
    assert.ok(verified.problems.includes('ARTIFACT_DIGEST_MISMATCH'));
    await assert.rejects(
      restoreBackup({ backupDir, targetStorePath: join(root, 'restored.sqlite') }),
      (error: unknown) => error instanceof PlatformError && error.code === 'BACKUP_VERIFY_FAILED',
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('an existing non-empty backup target is never overwritten', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-backup-existing-'));
  try {
    const storePath = join(root, 'control.sqlite');
    const service = new PlatformControlService(storePath);
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    service.close();
    const outDir = join(root, 'backup');
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, 'keep.txt'), 'do not delete');

    await assert.rejects(
      backupControlStore({ storePath, outDir }),
      (error: unknown) => error instanceof PlatformError && error.code === 'BACKUP_TARGET_NOT_EMPTY',
    );
    assert.equal(await readFile(join(outDir, 'keep.txt'), 'utf8'), 'do not delete');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// ── D27 演练用例：完整 backup →（篡改一字节）→ verify 拒绝 → restore → 摘要/数据逐项核对 ──

const sha256Hex = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

const exists = async (path: string): Promise<boolean> =>
  readFile(path).then(() => true).catch(() => false);

test('D27：store 单字节篡改被校验拒绝、恢复被阻止且目标不被创建', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-d27-tamper-store-'));
  try {
    const storePath = join(root, 'control.sqlite');
    const artifactsRoot = join(root, 'artifacts');
    await mkdir(artifactsRoot, { recursive: true });
    await writeFile(join(artifactsRoot, 'sealed.txt'), 'sealed-bytes');
    const service = new PlatformControlService(storePath);
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const project = service.createProject({ name: 'D27 项目' }, operator);
    const work = service.createWork(
      { projectId: project.projectId, appId: 'listing', appVersion: '1.0.0', title: 'D27 工作' },
      operator,
    );
    service.createWorkRun(work.workId, { goal: 'tamper one byte' }, operator);
    service.close();

    const backupDir = join(root, 'backup');
    const backup = await backupControlStore({ storePath, artifactsRoot, outDir: backupDir });

    // 篡改备份内 store 的一个字节
    const storeFile = join(backupDir, backup.manifest.store.file);
    const bytes = await readFile(storeFile);
    const at = Math.floor(bytes.length / 2);
    bytes[at] = bytes[at]! ^ 0xff;
    await writeFile(storeFile, bytes);

    const verified = await verifyBackup(backupDir);
    assert.equal(verified.ok, false);
    assert.ok(verified.problems.includes('STORE_DIGEST_MISMATCH'), `problems=${verified.problems.join(',')}`);

    const target = join(root, 'restored', 'control.sqlite');
    await assert.rejects(
      restoreBackup({ backupDir, targetStorePath: target }),
      (error: unknown) => error instanceof PlatformError && error.code === 'BACKUP_VERIFY_FAILED',
    );
    assert.equal(await exists(target), false, '校验失败时不得落盘');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('D27：从已验证备份恢复后 store 与产物的摘要、数据逐项一致', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-d27-restore-digest-'));
  try {
    const storePath = join(root, 'control.sqlite');
    const artifactsRoot = join(root, 'artifacts');
    await mkdir(artifactsRoot, { recursive: true });
    const artifactBytes = Buffer.from('sealed artifact payload');
    await writeFile(join(artifactsRoot, 'a.bin'), artifactBytes);
    await writeFile(join(artifactsRoot, 'b.txt'), 'second artifact');

    // 合成 store：直接建表灌数据，避免依赖服务生命周期，专测 backup/restore 的字节与数据一致性。
    const seed = new DatabaseSync(storePath);
    try {
      seed.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
      seed.exec("INSERT INTO items (name) VALUES ('alpha'), ('beta'), ('gamma')");
    } finally {
      seed.close();
    }

    const backupDir = join(root, 'backup');
    const backup = await backupControlStore({ storePath, artifactsRoot, outDir: backupDir });

    const restoredStore = join(root, 'restored', 'control.sqlite');
    const restoredArtifacts = join(root, 'restored', 'artifacts');
    const verified = await restoreBackup({ backupDir, targetStorePath: restoredStore, targetArtifactsRoot: restoredArtifacts });
    assert.equal(verified.ok, true);

    // 摘要逐项核对：恢复后的 store 字节摘要与清单一致
    assert.equal(sha256Hex(await readFile(restoredStore)), backup.manifest.store.digest);
    // 产物字节逐项一致
    assert.deepEqual(await readFile(join(restoredArtifacts, 'a.bin')), artifactBytes);
    assert.equal(await readFile(join(restoredArtifacts, 'b.txt'), 'utf8'), 'second artifact');

    // 数据逐项核对：恢复库中的行与原始逐行相等
    const restored = new DatabaseSync(restoredStore);
    try {
      const rows = restored.prepare('SELECT id, name FROM items ORDER BY id').all() as Array<{ id: number; name: string }>;
      assert.deepEqual(
        rows.map((row) => [row.id, row.name]),
        [
          [1, 'alpha'],
          [2, 'beta'],
          [3, 'gamma'],
        ],
      );
    } finally {
      restored.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('D27：死信重放仅限授权操作者，非操作者被拒绝且两类尝试都留审计', () => {
  const policy = new LocalOperatorPolicy();
  const audit: OpsReplayAudit[] = [];
  const op: Principal = { actorId: 'session:ops', kind: 'operator' };
  const svc: Principal = { actorId: 'service:worker', kind: 'service' };

  const granted = authorizeOpsReplay(policy, op, (event) => audit.push(event));
  assert.deepEqual(granted, { actorId: 'session:ops', kind: 'operator' });

  assert.throws(
    () => authorizeOpsReplay(policy, svc, (event) => audit.push(event)),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED',
  );

  assert.equal(audit.length, 2, '每次尝试都留一条审计');
  assert.deepEqual(
    audit.map((entry) => [entry.action, entry.kind, entry.allowed, entry.reason]),
    [
      ['DEAD_LETTER_REPLAY', 'operator', true, 'AUTHORIZED'],
      ['DEAD_LETTER_REPLAY', 'service', false, 'PLATFORM_AUTHORIZATION_DENIED'],
    ],
  );
});