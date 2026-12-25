/** DECJOINROOT1 仓级无库真实两包联调（PC 真桥 + K 真收端 + K 真写端）：
 *  - PC：createExplicitDecisionBridgeFromBinding 组合真泵（dispatchEvent）与固定连接原件读取器；
 *  - K：createDecisionDispatchReceiver + 真 submitEvidence/retractEvidence 落账，返回真 ACK；
 *  - PC 重投影核对 + verifyExplicitDecisionReceipt 通过后才 acknowledgeOutbox（DELIVERED）。
 *  仅内存 SQL 底层与可信环境（固定四域/服务主体/时钟）模拟；不启 PG、不联网、不跨包导入测试文件、
 *  不复制投影/摘要/业务逻辑、不伪造写口或回执。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExplicitDecisionStore } from '../../../packages/platform-control/src/delivery/explicit-decision-store.ts';
import {
  createExplicitDecisionBridgeFromBinding,
  EXPLICIT_DECISION_BRIDGE_FORBIDDEN,
} from '../../../packages/platform-control/src/delivery/explicit-decision-bridge.ts';
import {
  EXPLICIT_DECISION_CONFLICT,
  EXPLICIT_DECISION_EVENT_RECORDED,
  EXPLICIT_DECISION_EVENT_RETRACTED,
  EXPLICIT_DECISION_INVALID,
  EXPLICIT_DECISION_NOT_FOUND,
} from '../../../packages/platform-control/src/delivery/explicit-decision-codec.ts';
import {
  createDecisionDispatchReceiver,
  DECISION_DISPATCH_FORBIDDEN,
  DECISION_DISPATCH_MISMATCH,
} from '../../../packages/platform-knowledge/src/feedback/decision-dispatch-receiver.ts';
import { retractEvidence, submitEvidence } from '../../../packages/platform-knowledge/src/pg/store/decision-evidence.ts';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const APPEND_NOW = '2026-01-01T00:00:00.000Z';
const RETRACT_NOW = '2026-01-01T00:30:00.000Z';
const ACK_NOW = '2026-01-01T01:00:00.000Z';
const SCOPE = { tenantId: 'tenant-1', projectId: 'project-1', orgId: 'org-1', regionId: 'region-1' };
const OTHER_SCOPE = { ...SCOPE, regionId: 'region-2' };
const PRINCIPAL = { kind: 'service', actorId: 'svc-decision-bridge', orgId: 'org-1', region: 'region-1' };
const RESOLVER = () => ({ revision: 2, contentDigest: SHA_B, scope: 'project' });

const compactSql = (sql) => sql.replace(/\s+/g, ' ').trim();
const codeOf = (err) => (err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined);

const createMemoryDb = () => {
  let tables = { explicit_decisions: [], explicit_decision_outbox: [], knowledge_decision_evidence: [] };
  let orgId = null;

  const insertExplicit = (sql, params) => {
    const match = /^INSERT INTO (\w+)\(([^)]+)\) VALUES\(/.exec(sql);
    if (!match) throw new Error(`unsupported insert: ${sql}`);
    const table = match[1];
    const columns = match[2].split(',').map((column) => column.trim());
    const row = {};
    columns.forEach((column, index) => { row[column] = params[index]; });
    const rows = tables[table];
    if (rows === undefined) throw new Error(`unknown table: ${table}`);
    if (table === 'explicit_decisions') {
      const duplicate = rows.some((item) => item.evidence_id === row.evidence_id
        || (item.tenant_id === row.tenant_id && item.project_id === row.project_id && item.org_id === row.org_id
          && item.region_id === row.region_id && item.idempotency_key === row.idempotency_key));
      if (duplicate) return undefined;
    }
    if (table === 'explicit_decision_outbox') {
      const parent = tables.explicit_decisions.some((item) => item.tenant_id === row.tenant_id
        && item.project_id === row.project_id && item.org_id === row.org_id && item.region_id === row.region_id
        && item.evidence_id === row.evidence_id);
      if (!parent) throw Object.assign(new Error('insert or update violates foreign key constraint'), { code: '23503' });
      if (rows.some((item) => item.outbox_event_id === row.outbox_event_id)) return undefined;
    }
    rows.push(row);
    const returning = / RETURNING (\w+)$/.exec(sql);
    if (returning === null) return { changes: 1 };
    return { [returning[1]]: row[returning[1]] };
  };

  const selectExplicit = (sql, params) => {
    let body = sql;
    if (body.endsWith(' FOR UPDATE')) body = body.slice(0, -' FOR UPDATE'.length);
    const orderIndex = body.indexOf(' ORDER BY ');
    if (orderIndex >= 0) body = body.slice(0, orderIndex);
    const match = /^SELECT (.+?) FROM (\w+)(?: WHERE (.+))?$/.exec(body);
    if (!match) throw new Error(`unsupported select: ${sql}`);
    const columnPart = match[1];
    const table = match[2];
    const wherePart = match[3];
    const rows = tables[table] ?? [];
    let matched = rows;
    if (wherePart !== undefined) {
      let paramIndex = 0;
      const predicates = wherePart.split(' AND ').map((part) => {
        const condition = part.trim();
        if (condition.endsWith('=?')) {
          const column = condition.slice(0, -2).trim();
          const value = params[paramIndex];
          paramIndex += 1;
          return (row) => row[column] === value;
        }
        const literal = /^(\w+)='([^']*)'$/.exec(condition);
        if (literal) {
          const column = literal[1];
          const value = literal[2];
          return (row) => row[column] === value;
        }
        throw new Error(`unsupported where: ${condition}`);
      });
      matched = rows.filter((row) => predicates.every((predicate) => predicate(row)));
    }
    if (columnPart === '1 AS present') return matched.length > 0 ? [{ present: 1 }] : [];
    if (columnPart === '*') return matched.map((row) => ({ ...row }));
    const columns = columnPart.split(',').map((column) => column.trim());
    return matched.map((row) => {
      const out = {};
      for (const column of columns) out[column] = row[column];
      return out;
    });
  };

  const updateOutbox = (sql, params) => {
    if (!sql.startsWith("UPDATE explicit_decision_outbox SET state='DELIVERED', delivered_at=? WHERE ")) {
      throw new Error(`unsupported update: ${sql}`);
    }
    const deliveredAt = params[0];
    const [tenantId, projectId, org, regionId, outboxEventId] = params.slice(1);
    const hit = tables.explicit_decision_outbox.find((row) => row.tenant_id === tenantId
      && row.project_id === projectId && row.org_id === org && row.region_id === regionId
      && row.outbox_event_id === outboxEventId && row.state === 'PENDING');
    if (hit === undefined) return { changes: 0 };
    hit.state = 'DELIVERED';
    hit.delivered_at = deliveredAt;
    return { changes: 1 };
  };

  const insertKnowledgeEvidence = (sql, params) => {
    const match = /^INSERT INTO knowledge_decision_evidence\(([^)]+)\) VALUES\(/.exec(sql);
    if (!match) throw new Error(`unsupported K insert: ${sql}`);
    const columns = match[1].split(',').map((column) => column.trim());
    const row = {};
    columns.forEach((column, index) => { row[column] = params[index]; });
    tables.knowledge_decision_evidence.push(row);
  };

  const db = {
    instanceOrgId: 'org-1',
    transactionDepth: 0,
    transaction(fn) {
      const snapshot = JSON.parse(JSON.stringify(tables));
      const snapshotOrg = orgId;
      db.transactionDepth += 1;
      try {
        const result = fn();
        db.transactionDepth -= 1;
        return result;
      } catch (error) {
        tables = snapshot;
        orgId = snapshotOrg;
        db.transactionDepth -= 1;
        throw error;
      }
    },
    prepare(sql) {
      const compact = compactSql(sql);
      return {
        run(...params) {
          if (compact.startsWith('INSERT INTO ')) return insertExplicit(compact, params) ?? { changes: 0 };
          if (compact.startsWith('UPDATE ')) return updateOutbox(compact, params);
          throw new Error(`unsupported run: ${compact}`);
        },
        get(...params) {
          if (compact === "SELECT current_setting('app.org_id', true) AS org_id") return { org_id: orgId };
          if (compact.startsWith("SELECT set_config('app.org_id', ?, true)")) {
            orgId = String(params[0]);
            return {};
          }
          if (compact.startsWith('INSERT INTO ')) return insertExplicit(compact, params);
          if (compact.startsWith('UPDATE ')) return updateOutbox(compact, params);
          return selectExplicit(compact, params)[0];
        },
        all(...params) {
          return selectExplicit(compact, params);
        },
      };
    },
    query(sql, params) {
      const compact = compactSql(sql);
      if (compact.includes('FROM knowledge_revisions')) {
        const [entryId, revision, org, region, projectId] = params;
        if (entryId === 'kn-1' && revision === 2 && org === 'org-1' && region === 'region-1'
          && (projectId === undefined || projectId === 'project-1')) return [{ digest: SHA_B, scope: 'project' }];
        return [];
      }
      if (compact === 'SELECT * FROM knowledge_decision_evidence WHERE idempotency_key = ? FOR UPDATE') {
        return tables.knowledge_decision_evidence.filter((row) => row.idempotency_key === params[0]);
      }
      if (compact === 'SELECT * FROM knowledge_decision_evidence WHERE evidence_id = ? FOR UPDATE') {
        return tables.knowledge_decision_evidence.filter((row) => row.evidence_id === params[0]);
      }
      if (compact === 'SELECT 1 AS present FROM knowledge_decision_evidence WHERE evidence_id = ?') {
        return tables.knowledge_decision_evidence.some((row) => row.evidence_id === params[0]) ? [{ present: 1 }] : [];
      }
      throw new Error(`unsupported K query: ${compact}`);
    },
    execute(sql, params) {
      insertKnowledgeEvidence(compactSql(sql), params);
    },
  };
  return { db, get tables() { return tables; }, get orgId() { return orgId; } };
};

const appendInput = (idempotencyKey) => ({
  schemaVersion: 'decision-evidence/v1',
  idempotencyKey,
  runId: 'run-1',
  projectId: 'project-1',
  scenarioId: 'scene-1',
  target: {
    objectType: 'field', businessObjectId: 'bo-1', version: 'v1.0.0', revision: 2,
    sha256: SHA_A, formId: 'form-1', fieldName: 'lab-value',
  },
  knowledgeRef: { entryId: 'kn-1', revision: 2, contentDigest: SHA_B, scope: 'project' },
  decision: 'ADOPTED',
  reasonCode: 'APPLICABLE',
  rationale: '依据当前项目知识采纳该制品',
  nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING' },
  usageEvents: [{ kind: 'RETRIEVED', eventId: 'usage-1', runId: 'run-1' }],
});

const seedRecorded = (mem, idempotencyKey = 'idem-1', scope = SCOPE) => {
  const store = createExplicitDecisionStore(mem.db);
  return mem.db.transaction(() => store.appendServerDecision(scope, appendInput(idempotencyKey), {
    actorId: 'actor-1', roleId: 'clinician', now: APPEND_NOW,
  }));
};

const seedRetract = (mem, retractsEvidenceId, idempotencyKey = 'idem-retract-1') => {
  const store = createExplicitDecisionStore(mem.db);
  return mem.db.transaction(() => store.retractServerDecision(SCOPE, {
    idempotencyKey, retractsEvidenceId, rationale: '撤回理由',
  }, { actorId: 'actor-1', roleId: 'clinician', now: RETRACT_NOW }));
};

const outboxIdOf = (mem, eventType, evidenceId) => {
  const row = mem.tables.explicit_decision_outbox.find(
    (item) => item.event_type === eventType && item.evidence_id === evidenceId,
  );
  if (row === undefined) throw new Error(`missing outbox ${eventType}`);
  return String(row.outbox_event_id);
};

const outboxRow = (mem, outboxEventId) => {
  const row = mem.tables.explicit_decision_outbox.find((item) => item.outbox_event_id === outboxEventId);
  if (row === undefined) throw new Error(`missing outbox row ${outboxEventId}`);
  return row;
};

const bindingOf = (mem) => ({ connection: mem.db, transaction: mem.db.transaction });

/** 真桥（真泵+真读取器）+ 真 K 收端（真 submit/retractEvidence）；wrap 仅模拟传输层丢 ACK/篡改/并发变更。 */
const createChain = (mem, options = {}) => {
  const { principal = PRINCIPAL, wrap, tamperRetract } = options;
  const writes = [];
  const write = {
    submit(input, writeOptions) {
      const result = submitEvidence(mem.db, input, writeOptions, RESOLVER);
      writes.push({ kind: 'submit', duplicate: result.duplicate });
      return result;
    },
    retract(evidenceId, input, writeOptions) {
      const result = retractEvidence(mem.db, evidenceId, input, writeOptions);
      writes.push({ kind: 'retract', duplicate: result.duplicate });
      return tamperRetract === undefined ? result : tamperRetract(result, evidenceId);
    },
  };
  let receiver;
  const port = {
    receive(principalInput, requestInput) {
      const call = () => receiver.receive(principalInput, requestInput);
      return wrap === undefined ? call() : wrap(call);
    },
  };
  const bridge = createExplicitDecisionBridgeFromBinding({
    binding: bindingOf(mem), scope: SCOPE, principal, receiver: port, clock: () => ACK_NOW,
  });
  receiver = createDecisionDispatchReceiver({ originalReader: bridge.originalReader, write });
  return { bridge, receiver, writes };
};

const rejectionOf = async (action) => {
  try {
    await action();
  } catch (error) {
    return error;
  }
  return undefined;
};

test('RECORDED 真实联调：真泵→真 K 收端→真 submitEvidence→真 ACK→P 验后 DELIVERED', async () => {
  const mem = createMemoryDb();
  const seeded = seedRecorded(mem, 'idem-recorded');
  const outboxId = outboxIdOf(mem, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const { bridge, writes } = createChain(mem);
  const outcome = await bridge.pump.dispatchEvent(outboxId);
  assert.equal(outcome.kind, 'acknowledged');
  assert.equal(outcome.outboxEventId, outboxId);
  assert.equal(outcome.evidenceId, seeded.record.evidenceId);
  assert.equal(outcome.eventType, EXPLICIT_DECISION_EVENT_RECORDED);
  assert.equal(outcome.duplicate, false);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], { kind: 'submit', duplicate: false });
  assert.equal(mem.tables.knowledge_decision_evidence.length, 1);
  const row = mem.tables.knowledge_decision_evidence[0];
  assert.equal(row.evidence_id, seeded.record.evidenceId);
  assert.equal(row.idempotency_key, 'idem-recorded');
  assert.equal(row.state, 'ACTIVE');
  assert.equal(row.role_id, 'clinician');
  assert.equal(row.org_id, 'org-1');
  assert.equal(row.region_id, 'region-1');
  assert.equal(row.project_id, 'project-1');
  const outbox = outboxRow(mem, outboxId);
  assert.equal(outbox.state, 'DELIVERED');
  assert.equal(outbox.delivered_at, ACK_NOW);
  const replay = await bridge.pump.dispatchEvent(outboxId);
  assert.equal(replay.kind, 'already-delivered');
  assert.equal(writes.length, 1);
  assert.equal(mem.tables.knowledge_decision_evidence.length, 1);
});

test('父子撤回真实联调：父未送 wait 不写 K；父先 DELIVERED 后撤回随机 ID 落账且 ACK 回显 PC 证据ID', async () => {
  const mem = createMemoryDb();
  const seeded = seedRecorded(mem, 'idem-parent');
  const retracted = seedRetract(mem, seeded.record.evidenceId);
  const parentId = outboxIdOf(mem, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const retractId = outboxIdOf(mem, EXPLICIT_DECISION_EVENT_RETRACTED, retracted.record.evidenceId);
  const { bridge, writes } = createChain(mem);
  const wait = await bridge.pump.dispatchEvent(retractId);
  assert.equal(wait.kind, 'wait');
  assert.equal(wait.outboxEventId, retractId);
  assert.equal(writes.length, 0);
  assert.equal(mem.tables.knowledge_decision_evidence.length, 0);
  assert.equal(outboxRow(mem, retractId).state, 'PENDING');
  const first = await bridge.pump.dispatchEvent(parentId);
  assert.equal(first.kind, 'acknowledged');
  const second = await bridge.pump.dispatchEvent(retractId);
  assert.equal(second.kind, 'acknowledged');
  assert.equal(second.outboxEventId, retractId);
  assert.equal(second.evidenceId, retracted.record.evidenceId);
  assert.equal(second.eventType, EXPLICIT_DECISION_EVENT_RETRACTED);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], { kind: 'retract', duplicate: false });
  assert.equal(mem.tables.knowledge_decision_evidence.length, 2);
  const retractRow = mem.tables.knowledge_decision_evidence.find((row) => row.idempotency_key === 'idem-retract-1');
  assert.ok(retractRow);
  assert.equal(retractRow.retracts_evidence_id, seeded.record.evidenceId);
  assert.equal(retractRow.state, 'RETRACTED');
  assert.match(String(retractRow.evidence_id), /^[0-9a-f-]{36}$/);
  assert.notEqual(retractRow.evidence_id, retracted.record.evidenceId);
  assert.equal(outboxRow(mem, parentId).state, 'DELIVERED');
  assert.equal(outboxRow(mem, retractId).state, 'DELIVERED');
});

test('重试丢 ACK 幂等：K 已落账但 ACK 丢失→出站仍 PENDING；重试真重放 duplicate 且仅一行、P 后 ACK', async () => {
  const mem = createMemoryDb();
  const seeded = seedRecorded(mem, 'idem-retry');
  const outboxId = outboxIdOf(mem, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  let lost = true;
  const { bridge, writes } = createChain(mem, {
    wrap: (call) => {
      const ack = call();
      if (lost) {
        lost = false;
        throw new Error('ACK_LOST');
      }
      return ack;
    },
  });
  const first = await rejectionOf(() => bridge.pump.dispatchEvent(outboxId));
  assert.equal(first instanceof Error, true);
  assert.equal(first.message, 'ACK_LOST');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].duplicate, false);
  assert.equal(mem.tables.knowledge_decision_evidence.length, 1);
  assert.equal(outboxRow(mem, outboxId).state, 'PENDING');
  assert.equal(outboxRow(mem, outboxId).delivered_at, null);
  const retry = await bridge.pump.dispatchEvent(outboxId);
  assert.equal(retry.kind, 'acknowledged');
  assert.equal(retry.duplicate, false);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].duplicate, true);
  assert.equal(mem.tables.knowledge_decision_evidence.length, 1);
  assert.equal(outboxRow(mem, outboxId).state, 'DELIVERED');
  assert.equal(outboxRow(mem, outboxId).delivered_at, ACK_NOW);
});

test('错域与 operator：operator 主体构造期拒；异域事件 notFound 零写零 ACK；K 收端 operator 拒', async () => {
  const mem = createMemoryDb();
  const own = seedRecorded(mem, 'idem-own', SCOPE);
  const other = seedRecorded(mem, 'idem-other', OTHER_SCOPE);
  const ownId = outboxIdOf(mem, EXPLICIT_DECISION_EVENT_RECORDED, own.record.evidenceId);
  const otherId = outboxIdOf(mem, EXPLICIT_DECISION_EVENT_RECORDED, other.record.evidenceId);
  for (const principal of [
    { ...PRINCIPAL, kind: 'operator' },
    { ...PRINCIPAL, orgId: 'org-2' },
    { ...PRINCIPAL, region: 'region-2' },
  ]) {
    assert.throws(() => createExplicitDecisionBridgeFromBinding({
      binding: bindingOf(mem), scope: SCOPE, principal, receiver: { receive: () => ({}) },
    }), (err) => codeOf(err) === EXPLICIT_DECISION_BRIDGE_FORBIDDEN);
  }
  const { bridge, receiver, writes } = createChain(mem);
  const caught = await rejectionOf(() => bridge.pump.dispatchEvent(otherId));
  assert.equal(codeOf(caught), EXPLICIT_DECISION_NOT_FOUND);
  assert.equal(writes.length, 0);
  assert.equal(mem.tables.knowledge_decision_evidence.length, 0);
  assert.equal(outboxRow(mem, otherId).state, 'PENDING');
  assert.equal(outboxRow(mem, ownId).state, 'PENDING');
  assert.throws(() => receiver.receive(
    { kind: 'operator', actorId: 'op-1', orgId: 'org-1', region: 'region-1' },
    { scope: { ...SCOPE }, outboxEventId: ownId },
  ), (err) => String(err && err.message).includes(DECISION_DISPATCH_FORBIDDEN));
  assert.equal(writes.length, 0);
  assert.equal(mem.tables.knowledge_decision_evidence.length, 0);
});

test('篡改回执无 ACK：K 真 ACK 摘要被改→PC 验拒、出站保持 PENDING 且未 DELIVERED', async () => {
  const mem = createMemoryDb();
  const seeded = seedRecorded(mem, 'idem-tamper');
  const outboxId = outboxIdOf(mem, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const { bridge, writes } = createChain(mem, {
    wrap: (call) => ({ ...call(), contentDigest: 'c'.repeat(64) }),
  });
  const caught = await rejectionOf(() => bridge.pump.dispatchEvent(outboxId));
  assert.equal(codeOf(caught), EXPLICIT_DECISION_INVALID);
  assert.equal(writes.length, 1);
  assert.equal(outboxRow(mem, outboxId).state, 'PENDING');
  assert.equal(outboxRow(mem, outboxId).delivered_at, null);
});

test('投递期原件变更无 ACK：K 真收后 PC 重投影冲突，出站保持 PENDING', async () => {
  const mem = createMemoryDb();
  const seeded = seedRecorded(mem, 'idem-changed');
  const outboxId = outboxIdOf(mem, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const { bridge, writes } = createChain(mem, {
    wrap: (call) => {
      const ack = call();
      const outbox = outboxRow(mem, outboxId);
      const payload = JSON.parse(String(outbox.payload));
      payload.rationale = '被并发篡改';
      outbox.payload = JSON.stringify(payload);
      for (const row of mem.tables.explicit_decisions) {
        for (const key of Object.keys(row)) {
          if (row[key] === '依据当前项目知识采纳该制品') row[key] = '被并发篡改';
        }
      }
      return ack;
    },
  });
  const caught = await rejectionOf(() => bridge.pump.dispatchEvent(outboxId));
  assert.equal(codeOf(caught), EXPLICIT_DECISION_CONFLICT);
  assert.equal(writes.length, 1);
  assert.equal(outboxRow(mem, outboxId).state, 'PENDING');
  assert.equal(outboxRow(mem, outboxId).delivered_at, null);
});

/** 撤回返回负例：真撤回已由真 retractEvidence 落账、K 收端核对前单因素改 write.retract 返回副本；
 *  断言真收端错误码与 detail、真撤回已调用、PC 零新增 ACK、孩子出站保持 PENDING。 */
const assertRetractTamper = async (tamper, expectedDetail) => {
  const mem = createMemoryDb();
  const seeded = seedRecorded(mem, 'idem-tamper-parent');
  const retracted = seedRetract(mem, seeded.record.evidenceId, 'idem-tamper-retract');
  const parentId = outboxIdOf(mem, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const retractId = outboxIdOf(mem, EXPLICIT_DECISION_EVENT_RETRACTED, retracted.record.evidenceId);
  const { bridge, writes } = createChain(mem, { tamperRetract: tamper });
  const parent = await bridge.pump.dispatchEvent(parentId);
  assert.equal(parent.kind, 'acknowledged');
  const caught = await rejectionOf(() => bridge.pump.dispatchEvent(retractId));
  assert.equal(caught instanceof Error, true);
  assert.equal(caught.message, `${DECISION_DISPATCH_MISMATCH}: ${expectedDetail}`);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], { kind: 'retract', duplicate: false });
  assert.equal(mem.tables.knowledge_decision_evidence.length, 2);
  const retractRow = mem.tables.knowledge_decision_evidence.find((row) => row.idempotency_key === 'idem-tamper-retract');
  assert.ok(retractRow);
  assert.equal(retractRow.state, 'RETRACTED');
  assert.equal(retractRow.retracts_evidence_id, seeded.record.evidenceId);
  assert.notEqual(retractRow.evidence_id, retracted.record.evidenceId);
  assert.equal(outboxRow(mem, parentId).state, 'DELIVERED');
  assert.equal(outboxRow(mem, retractId).state, 'PENDING');
  assert.equal(outboxRow(mem, retractId).delivered_at, null);
};

test('撤回返回同号撤回ID负例：真撤回已落账后单因素改返回证据ID为父ID→真收端 MISMATCH write.retractEvidenceId、零新增 ACK', async () => {
  await assertRetractTamper(
    (result, targetEvidenceId) => ({ ...result, record: { ...result.record, evidenceId: targetEvidenceId } }),
    'write.retractEvidenceId',
  );
});

test('撤回返回错指纹负例：真撤回已落账后单因素改返回记录指纹→真收端 MISMATCH write.fingerprint、零新增 ACK', async () => {
  await assertRetractTamper(
    (result) => ({ ...result, record: { ...result.record, rationale: '被改返回指纹' } }),
    'write.fingerprint',
  );
});

test('撤回返回错父ID负例：真撤回已落账后单因素改返回父ID→真收端 MISMATCH write.retractsEvidenceId、零新增 ACK', async () => {
  await assertRetractTamper(
    (result) => ({ ...result, retractsEvidenceId: 'wrong-parent-id' }),
    'write.retractsEvidenceId',
  );
});
