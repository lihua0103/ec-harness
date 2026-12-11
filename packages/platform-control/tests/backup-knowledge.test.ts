// P0-4：权威知识库纳入备份 / 校验 / 恢复。
// 覆盖：向后兼容（无 knowledge 段）、knowledge 段备份与校验、缺失/空库拒绝、单字节篡改、
//       带旧 WAL 的目标恢复（P0-2）、恢复失败不替换 store（P0-3）、恢复后知识内容一致。
// 全部使用合成数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import { createApprovedAbstractionChecker, type SafeSeed } from '@ec-clinical/platform-knowledge/safety';
import { PlatformControlService } from '../src/service.js';
import { backupControlStore, restoreBackup, verifyBackup } from '../src/backup.js';
import { PlatformError } from '../src/registry.js';
import { draft } from './helpers.js';
import type { Principal } from '../src/policy.js';

const operator: Principal = { actorId: 'session:backup-knowledge', kind: 'operator' };
const sha256Hex = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
const exists = async (path: string): Promise<boolean> =>
  stat(path)
    .then(() => true)
    .catch(() => false);

/** 合成安全种子（与 run-knowledge 测试同款），让知识库里有可核对的实际修订。 */
const knowledgeSeed: SafeSeed = {
  knowledgeId: 'dm-listing.backup-seed',
  topics: ['backup-seed'],
  cardMeta: null,
  abstraction: {
    applicability: ['P0-4 backup/restore synthetic fixture'],
    method: 'Persist one synthetic knowledge revision and restore it byte-for-byte.',
    validationStrategy: 'backup-seed claim',
    limitations: ['Not a clinical or production claim.'],
    syntheticCases: [{ input: '1,2,3', expected: '1,2,3' }],
    version: '1.0.0',
  },
};
const safetyChecker = createApprovedAbstractionChecker([{ abstraction: knowledgeSeed.abstraction, topics: knowledgeSeed.topics }]);

/** 建一个真实的控制面库（平台身份由 PlatformControlService 写入）并留下可核对的 Run 历史。 */
function seedControlStore(storePath: string): void {
  const service = new PlatformControlService(storePath);
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const project = service.createProject({ name: 'P0-4 备份项目' }, operator);
    const work = service.createWork(
      { projectId: project.projectId, appId: 'listing', appVersion: '1.0.0', title: 'P0-4 备份工作' },
      operator,
    );
    service.createWorkRun(work.workId, { goal: 'backup knowledge' }, operator);
  } finally {
    service.close();
  }
}

/** 建一个真实的知识库（平台身份由 KnowledgeStore 写入）并捕获一条修订。 */
function seedKnowledgeStore(knowledgePath: string): void {
  const knowledge = new KnowledgeService(knowledgePath, { safetyChecker });
  try {
    const captured = knowledge.capture({ pluginId: 'dm-listing' }, knowledgeSeed);
    assert.equal(captured.knowledgeId, knowledgeSeed.knowledgeId);
  } finally {
    knowledge.close();
  }
}

/** 直接读知识修订行：恢复前后逐行比对实际内容，而不是只看字节。 */
function readKnowledgeRevisions(knowledgePath: string): Array<{ id: string; revision: number; state: string; digest: string }> {
  const db = new DatabaseSync(knowledgePath, { readOnly: true });
  try {
    return db
      .prepare('SELECT id, revision, state, digest FROM knowledge_revisions ORDER BY id, revision')
      .all()
      .map((row) => ({
        id: String((row as Record<string, unknown>).id),
        revision: Number((row as Record<string, unknown>).revision),
        state: String((row as Record<string, unknown>).state),
        digest: String((row as Record<string, unknown>).digest),
      }));
  } finally {
    db.close();
  }
}

/** 造一个带平台身份的合成 SQLite 库；备份入口只接受非 0/0 的身份。 */
function createSyntheticStore(path: string, options: { applicationId: number; userVersion: number; ddl: string; dml: string }): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA application_id=${options.applicationId}; PRAGMA user_version=${options.userVersion};`);
    db.exec(options.ddl);
    db.exec(options.dml);
  } finally {
    db.close();
  }
}

/**
 * 在目标库上留下「备份时点之后」的 WAL：开 WAL、关自动 checkpoint、写入后把 -wal/-shm 复制下来，
 * 关闭连接（SQLite 会 checkpoint 并删除 WAL），再把复制件放回原处——等价于进程崩溃后遗留的旧 WAL。
 * 恢复若不先清理旧 WAL，重开时就会被重放。
 */
async function leaveStaleWal(path: string, postBackupSql: string): Promise<void> {
  const db = new DatabaseSync(path);
  let wal: Buffer;
  let shm: Buffer;
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
    db.exec(postBackupSql);
    wal = await readFile(`${path}-wal`);
    shm = await readFile(`${path}-shm`);
  } finally {
    db.close();
  }
  await writeFile(`${path}-wal`, wal);
  await writeFile(`${path}-shm`, shm);
}

test('P0-4/1：不传 knowledgeStorePath 时 manifest 保持旧 v1 格式（无 knowledge 段）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-backup-compat-'));
  try {
    const storePath = join(root, 'control.sqlite');
    seedControlStore(storePath);
    const backupDir = join(root, 'backup');
    const backup = await backupControlStore({ storePath, outDir: backupDir });

    assert.equal(Object.hasOwn(backup.manifest, 'knowledge'), false, '不得凭空增加 knowledge 字段');
    // NFR-04：清单新增 facts 段（事实水位 + 恢复代次），与 knowledge 段互不影响。
    assert.deepEqual(Object.keys(backup.manifest).sort(), ['createdAt', 'facts', 'format', 'store']);
    const persisted = JSON.parse(await readFile(join(backupDir, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(Object.hasOwn(persisted, 'knowledge'), false, '落盘 manifest 同样保持旧格式');
    assert.equal((await verifyBackup(backupDir)).ok, true);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P0-4/2：传入 knowledgeStorePath 时备份包含 knowledge.sqlite 且 verify 通过', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-backup-knowledge-'));
  try {
    const storePath = join(root, 'control.sqlite');
    const knowledgePath = join(root, 'knowledge.sqlite');
    seedControlStore(storePath);
    seedKnowledgeStore(knowledgePath);

    const backupDir = join(root, 'backup');
    const backup = await backupControlStore({ storePath, knowledgeStorePath: knowledgePath, outDir: backupDir });

    assert.ok(backup.manifest.knowledge, 'manifest 必须含 knowledge 段');
    assert.equal(backup.manifest.knowledge.file, 'knowledge.sqlite');
    const knowledgeData = await readFile(join(backupDir, 'knowledge.sqlite'));
    assert.equal(backup.manifest.knowledge.bytes, knowledgeData.length);
    assert.equal(backup.manifest.knowledge.digest, sha256Hex(knowledgeData));
    assert.ok(await exists(join(backupDir, 'control.sqlite')));

    const verified = await verifyBackup(backupDir);
    assert.deepEqual(verified.problems, []);
    assert.equal(verified.ok, true);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P0-4/3：知识库不存在时 backup 拒绝且不留半成品（不静默创建空库）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-backup-knowledge-missing-'));
  try {
    const storePath = join(root, 'control.sqlite');
    seedControlStore(storePath);
    const missingKnowledge = join(root, 'does-not-exist.sqlite');
    const backupDir = join(root, 'backup');

    await assert.rejects(
      backupControlStore({ storePath, knowledgeStorePath: missingKnowledge, outDir: backupDir }),
      (error: unknown) => error instanceof PlatformError && error.code === 'KNOWLEDGE_STORE_MISSING',
    );
    assert.equal(await exists(missingKnowledge), false, '不得顺手创建源知识库');
    assert.equal(await exists(backupDir), false, '失败的备份不得留下目录');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P0-4/4：空知识库（application_id/user_version 均为 0）被拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-backup-knowledge-empty-'));
  try {
    const storePath = join(root, 'control.sqlite');
    seedControlStore(storePath);

    // 有表、有字节，但没有平台身份：外部构造/未初始化库。
    const uninitialized = join(root, 'uninitialized.sqlite');
    const raw = new DatabaseSync(uninitialized);
    try {
      raw.exec('CREATE TABLE placeholder (id INTEGER PRIMARY KEY, value TEXT)');
      raw.exec("INSERT INTO placeholder (value) VALUES ('not a knowledge store')");
    } finally {
      raw.close();
    }
    assert.ok((await stat(uninitialized)).size > 0, '前置：文件非空，排除「文件不存在」分支');
    await assert.rejects(
      backupControlStore({ storePath, knowledgeStorePath: uninitialized, outDir: join(root, 'backup-uninitialized') }),
      (error: unknown) =>
        error instanceof PlatformError &&
        error.code === 'KNOWLEDGE_STORE_NOT_A_DATABASE' &&
        // 0/0 必须被识别为「不是知识库」；具体命名随实现（身份不匹配 / 全零）都算拒绝。
        /APPLICATION_ID/.test(error.message),
    );
    assert.equal(await exists(join(root, 'backup-uninitialized')), false);

    // 0 字节文件同样是「缺失」，不是可备份的空库。
    const zeroByte = join(root, 'zero-byte.sqlite');
    await writeFile(zeroByte, Buffer.alloc(0));
    await assert.rejects(
      backupControlStore({ storePath, knowledgeStorePath: zeroByte, outDir: join(root, 'backup-zero') }),
      (error: unknown) => error instanceof PlatformError && error.code === 'KNOWLEDGE_STORE_MISSING',
    );
    assert.equal(await exists(join(root, 'backup-zero')), false);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P0-4/4b：控制面库不能冒充知识库，知识库也不能冒充控制面库', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-backup-known-identity-'));
  try {
    const storePath = join(root, 'control.sqlite');
    const knowledgePath = join(root, 'knowledge.sqlite');
    seedControlStore(storePath);
    seedKnowledgeStore(knowledgePath);

    // 两个库都有非零身份，但彼此的 application_id 不同：交换位置必须被拒绝。
    await assert.rejects(
      backupControlStore({ storePath, knowledgeStorePath: storePath, outDir: join(root, 'backup-swap-knowledge') }),
      (error: unknown) => error instanceof PlatformError && error.code === 'KNOWLEDGE_STORE_NOT_A_DATABASE',
    );
    await assert.rejects(
      backupControlStore({ storePath: knowledgePath, outDir: join(root, 'backup-swap-store') }),
      (error: unknown) => error instanceof PlatformError && error.code === 'BACKUP_SOURCE_NOT_A_DATABASE',
    );
    assert.equal(await exists(join(root, 'backup-swap-knowledge')), false);
    assert.equal(await exists(join(root, 'backup-swap-store')), false);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P0-4/5：knowledge.sqlite 篡改一字节 → verify 报 KNOWLEDGE_*_MISMATCH 并阻止恢复', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-backup-knowledge-tamper-'));
  try {
    const storePath = join(root, 'control.sqlite');
    const knowledgePath = join(root, 'knowledge.sqlite');
    seedControlStore(storePath);
    seedKnowledgeStore(knowledgePath);

    const backupDir = join(root, 'backup');
    await backupControlStore({ storePath, knowledgeStorePath: knowledgePath, outDir: backupDir });

    const tamperedFile = join(backupDir, 'knowledge.sqlite');
    const bytes = await readFile(tamperedFile);
    const at = Math.floor(bytes.length / 2);
    bytes[at] = bytes[at]! ^ 0xff;
    await writeFile(tamperedFile, bytes);

    const verified = await verifyBackup(backupDir);
    assert.equal(verified.ok, false);
    assert.ok(
      verified.problems.some((problem) => /^KNOWLEDGE_.*_MISMATCH$/.test(problem)),
      `problems=${verified.problems.join(',')}`,
    );

    const target = join(root, 'restored', 'control.sqlite');
    await assert.rejects(
      restoreBackup({
        backupDir,
        targetStorePath: target,
        targetKnowledgePath: join(root, 'restored', 'knowledge.sqlite'),
      }),
      (error: unknown) => error instanceof PlatformError && error.code === 'BACKUP_VERIFY_FAILED',
    );
    assert.equal(await exists(target), false, '校验失败时一个字节都不落盘');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P0-4/6：恢复到带旧 -wal/-shm 的目标目录后，数据等于备份内容（不重放备份后的写入）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-backup-stale-wal-'));
  try {
    // 合成源库：先造一份「备份时点」的数据。
    const sourceStore = join(root, 'source-control.sqlite');
    createSyntheticStore(sourceStore, {
      applicationId: 1162038092,
      userVersion: 1,
      ddl: 'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)',
      dml: "INSERT INTO items (name) VALUES ('baseline')",
    });
    const sourceKnowledge = join(root, 'source-knowledge.sqlite');
    createSyntheticStore(sourceKnowledge, {
      applicationId: 1162038091,
      userVersion: 12,
      ddl: 'CREATE TABLE knowledge_revisions (id TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(id, revision))',
      dml: "INSERT INTO knowledge_revisions (id, revision) VALUES ('k-baseline', 1)",
    });

    const backupDir = join(root, 'backup');
    const backup = await backupControlStore({
      storePath: sourceStore,
      knowledgeStorePath: sourceKnowledge,
      outDir: backupDir,
    });
    assert.ok(backup.manifest.knowledge);

    // 目标 = 备份内容的副本，然后在它上面产生「备份时点之后」的 WAL。
    const targetDir = join(root, 'target');
    await mkdir(targetDir, { recursive: true });
    const targetStore = join(targetDir, 'control.sqlite');
    const targetKnowledge = join(targetDir, 'knowledge.sqlite');
    await copyFile(join(backupDir, 'control.sqlite'), targetStore);
    await copyFile(join(backupDir, 'knowledge.sqlite'), targetKnowledge);
    await leaveStaleWal(targetStore, "INSERT INTO items (name) VALUES ('post-backup')");
    await leaveStaleWal(targetKnowledge, "INSERT INTO knowledge_revisions (id, revision) VALUES ('k-post-backup', 1)");
    assert.ok(await exists(`${targetStore}-wal`), '前置：目标目录确实带着旧 WAL');
    assert.ok(await exists(`${targetKnowledge}-wal`), '前置：知识库目标也带着旧 WAL');

    await restoreBackup({ backupDir, targetStorePath: targetStore, targetKnowledgePath: targetKnowledge });

    // P0-2：两侧旧 -wal/-shm 都必须在替换前被删除。
    assert.equal(await exists(`${targetStore}-wal`), false, 'store 旧 WAL 必须被清理');
    assert.equal(await exists(`${targetStore}-shm`), false, 'store 旧 SHM 必须被清理');
    assert.equal(await exists(`${targetKnowledge}-wal`), false, 'knowledge 旧 WAL 必须被清理');
    assert.equal(await exists(`${targetKnowledge}-shm`), false, 'knowledge 旧 SHM 必须被清理');
    assert.equal(sha256Hex(await readFile(targetStore)), backup.manifest.store.digest);
    assert.equal(sha256Hex(await readFile(targetKnowledge)), backup.manifest.knowledge!.digest);

    // 重开（SQLite 的重放只发生在打开时）：只能看到备份时点的数据。
    const reopened = new DatabaseSync(targetStore);
    try {
      const names = (reopened.prepare('SELECT name FROM items ORDER BY id').all() as Array<{ name: string }>).map((row) => row.name);
      assert.deepEqual(names, ['baseline'], '不得出现备份时点之后的写入');
    } finally {
      reopened.close();
    }
    const reopenedKnowledge = new DatabaseSync(targetKnowledge);
    try {
      const ids = (reopenedKnowledge.prepare('SELECT id FROM knowledge_revisions ORDER BY id').all() as Array<{ id: string }>).map((row) => row.id);
      assert.deepEqual(ids, ['k-baseline'], '知识库同样不得重放备份后的写入');
    } finally {
      reopenedKnowledge.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P0-4/7：恢复在产物阶段失败时，store 未被替换且暂存被清理', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-backup-restore-fail-'));
  try {
    const storePath = join(root, 'control.sqlite');
    const artifactsRoot = join(root, 'artifacts');
    await mkdir(artifactsRoot, { recursive: true });
    await writeFile(join(artifactsRoot, 'sealed.txt'), 'sealed');
    seedControlStore(storePath);
    const backupDir = join(root, 'backup');
    await backupControlStore({ storePath, artifactsRoot, outDir: backupDir });

    // 目标 store 已有明确内容；用普通文件挡住产物目录的父路径，让 mkdir 在产物阶段失败。
    const targetDir = join(root, 'target');
    await mkdir(targetDir, { recursive: true });
    const targetStore = join(targetDir, 'control.sqlite');
    const previousBytes = Buffer.from('PREVIOUS-STORE-BYTES-MUST-SURVIVE');
    await writeFile(targetStore, previousBytes);
    const blocker = join(root, 'blocker');
    await writeFile(blocker, 'not a directory');

    await assert.rejects(
      restoreBackup({ backupDir, targetStorePath: targetStore, targetArtifactsRoot: join(blocker, 'artifacts') }),
    );

    assert.deepEqual(await readFile(targetStore), previousBytes, '失败恢复不得替换已存在的 store');
    const leftovers = (await readdir(targetDir)).filter(
      (name) => name.includes('.restoring-') || name.includes('.replaced-'),
    );
    assert.deepEqual(leftovers, [], '暂存文件必须清理');
    assert.equal(await exists(join(blocker, 'artifacts')), false);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P0-4/7b：知识库目标已存在时，store 替换后知识库失败会回滚 store 与旧 WAL', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-backup-knowledge-rollback-'));
  try {
    const storePath = join(root, 'control.sqlite');
    const knowledgePath = join(root, 'knowledge.sqlite');
    seedControlStore(storePath);
    seedKnowledgeStore(knowledgePath);
    const backupDir = join(root, 'backup');
    await backupControlStore({ storePath, knowledgeStorePath: knowledgePath, outDir: backupDir });

    // 目标 store 有旧内容；知识库目标是一个目录——与备份里的文件资产种类不符，
    // 必然在 store rename 之后失败，用来验证多资产回滚（P0-3）。
    const targetDir = join(root, 'target');
    await mkdir(targetDir, { recursive: true });
    const targetStore = join(targetDir, 'control.sqlite');
    const previousStore = Buffer.from('PREVIOUS-STORE');
    await writeFile(targetStore, previousStore);
    await writeFile(`${targetStore}-wal`, 'stale-wal');
    const blockedKnowledge = join(root, 'blocked-knowledge');
    await mkdir(blockedKnowledge, { recursive: true });
    await writeFile(join(blockedKnowledge, 'child'), 'keep-me');

    await assert.rejects(
      restoreBackup({ backupDir, targetStorePath: targetStore, targetKnowledgePath: blockedKnowledge }),
      (error: unknown) => error instanceof PlatformError && error.code === 'RESTORE_ASSET_KIND_MISMATCH',
    );

    assert.deepEqual(await readFile(targetStore), previousStore, 'store 必须回到恢复前的内容');
    assert.equal(await readFile(`${targetStore}-wal`, 'utf8'), 'stale-wal', '旧 WAL 必须原样放回');
    assert.equal(await readFile(join(blockedKnowledge, 'child'), 'utf8'), 'keep-me', '知识库目标目录不得被动过');
    const leftovers = (await readdir(targetDir)).filter(
      (name) => name.includes('.restoring-') || name.includes('.replaced-'),
    );
    assert.deepEqual(leftovers, [], '暂存与让位文件都必须清理');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('P0-4/8：恢复后知识库字节与修订内容都与备份一致；未给知识目标则拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-backup-knowledge-restore-'));
  try {
    const storePath = join(root, 'control.sqlite');
    const knowledgePath = join(root, 'knowledge.sqlite');
    seedControlStore(storePath);
    seedKnowledgeStore(knowledgePath);
    const originalRevisions = readKnowledgeRevisions(knowledgePath);
    assert.equal(originalRevisions.length, 1, '前置：合成知识库含一条修订');

    const backupDir = join(root, 'backup');
    const backup = await backupControlStore({ storePath, knowledgeStorePath: knowledgePath, outDir: backupDir });

    // 恢复后 Run 的知识引用要求知识目标必须显式给出，不能静默丢弃知识段。
    await assert.rejects(
      restoreBackup({ backupDir, targetStorePath: join(root, 'no-knowledge-target', 'control.sqlite') }),
      (error: unknown) => error instanceof PlatformError && error.code === 'KNOWLEDGE_TARGET_REQUIRED',
    );

    const restoredStore = join(root, 'restored', 'control.sqlite');
    const restoredKnowledge = join(root, 'restored', 'knowledge.sqlite');
    const verification = await restoreBackup({
      backupDir,
      targetStorePath: restoredStore,
      targetKnowledgePath: restoredKnowledge,
    });
    assert.equal(verification.ok, true);

    assert.equal(sha256Hex(await readFile(restoredKnowledge)), backup.manifest.knowledge!.digest, '恢复后知识库字节与清单一致');
    assert.deepEqual(readKnowledgeRevisions(restoredKnowledge), originalRevisions, '恢复后知识修订逐行一致');

    // 恢复出来的知识库必须是可重新打开的真实平台库。
    const reopened = new KnowledgeService(restoredKnowledge, { safetyChecker });
    try {
      const snapshot = reopened.capture({ pluginId: 'dm-listing' }, { ...knowledgeSeed, knowledgeId: 'dm-listing.after-restore' });
      assert.equal(snapshot.knowledgeId, 'dm-listing.after-restore');
    } finally {
      reopened.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
