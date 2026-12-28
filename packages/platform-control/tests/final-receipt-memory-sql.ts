/** EL-03 权威 FinalReceipt 存储的纯内存 SQL 语义补充（测试夹具专用）。
 *  非 PG 定点用例改用真实 PgPlatformStore（受控写入器 + 同连接事务围栏，不绕过生产闸）后，
 *  夹具的假连接需按真实 SQL 形状服务：签发三写（delivery_final_receipts / delivery_revision_allocations
 *  / delivery_outbox）、回执查询（receipt_id / idempotency_key / 最新 final / issuance_key / 身份修订）、
 *  状态迁移 UPDATE、序列 MAX 与事务咨询锁。只匹配这些固定形状；未命中返回 undefined 交给各夹具原有处理。
 *  合成数据，无真实业务数据；不连任何 PG。 */
export const RECEIPT_COLUMN_NAMES = [
  'receipt_id', 'schema_version', 'idempotency_key', 'issuance_key', 'tenant_id', 'project_id', 'artifact_id', 'revision',
  'receipt_type', 'terminal_state', 'state', 'previous_state', 'state_changed_at', 'producer_run_id', 'formation_id',
  'review_attempt_id', 'consumer_run_id', 'consumer_purpose', 'consumer_authorized', 'eligibility_state',
  'eligibility_frozen_at', 'eligibility_snapshot_digest', 'fence_token', 'parent_receipt_id', 'artifact_path',
  'artifact_sha256', 'artifact_size_bytes', 'artifact_media_type', 'receipt_digest', 'payload', 'created_at',
  'updated_at', 'revoked_by', 'revoked_reason', 'supersedes', 'outbox_event_id',
] as const;

const ALLOCATION_COLUMN_NAMES = [
  'tenant_id', 'project_id', 'artifact_id', 'revision', 'idempotency_key', 'issuance_key', 'receipt_id',
  'content_sha256', 'allocated_at', 'fence_token',
] as const;

export interface ReceiptAuxState {
  receipts: Array<Record<string, unknown>>;
  allocations: Array<Record<string, unknown>>;
  outbox: Array<Record<string, unknown>>;
}

const auxByState = new WeakMap<object, ReceiptAuxState>();

/** 每个测试 state 对象对应的辅助表（夹具 state 自身没有 receipts 字段时回退到这里）。 */
export function receiptAux(state: object): ReceiptAuxState {
  let aux = auxByState.get(state);
  if (aux === undefined) {
    aux = { receipts: [], allocations: [], outbox: [] };
    auxByState.set(state, aux);
  }
  return aux;
}

/** 预置历史已占修订号（如协作流水 1..4 已占存储序号）：仅补分配账，供 MAX 序列计算。 */
export function seedRevisionAllocations(
  state: object,
  rows: ReadonlyArray<{ tenantId: string; projectId: string; artifactId: string; revision: number }>,
): void {
  const aux = receiptAux(state);
  for (const row of rows) {
    aux.allocations.push({
      tenant_id: row.tenantId, project_id: row.projectId, artifact_id: row.artifactId, revision: row.revision,
    });
  }
}

const receiptTable = (state: object): Array<Record<string, unknown>> => {
  const own = (state as { receipts?: unknown }).receipts;
  return Array.isArray(own) ? own as Array<Record<string, unknown>> : receiptAux(state).receipts;
};

/** 写入器落库的完整行（带 receipt_digest/payload；夹具预置的简化行不算）。 */
const fullReceiptRows = (state: object): Array<Record<string, unknown>> =>
  receiptTable(state).filter((row) => row !== null && typeof row === 'object' && row.receipt_digest !== undefined);

const duplicate = (constraint: string): Error =>
  Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), { code: '23505' });

/** SELECT 形状：返回行数组；未命中返回 undefined。 */
export function receiptStoreSelect(
  sql: string,
  params: readonly unknown[],
  state: object,
): Record<string, unknown>[] | undefined {
  if (sql.includes('pg_advisory_xact_lock')) return [{ locked: true }];
  if (sql.includes('FROM delivery_revision_allocations') && /MAX\(revision\)/.test(sql)) {
    const [tenantId, projectId, artifactId] = params;
    let max = 0;
    for (const row of receiptAux(state).allocations) {
      if (row.tenant_id === tenantId && row.project_id === projectId && row.artifact_id === artifactId) {
        max = Math.max(max, Number(row.revision));
      }
    }
    // 别名按 SQL 原文取（max_revision / maxrev 两种调用方并存）；无历史分配时 MAX 回 NULL。
    const alias = /AS\s+(\w+)/i.exec(sql)?.[1] ?? 'max_revision';
    return [{ [alias]: max === 0 ? null : String(max) }];
  }
  if (sql.includes('FROM delivery_final_receipts') && sql.includes('schema_version')) {
    const rows = fullReceiptRows(state);
    if (sql.includes('WHERE receipt_id=?')) return rows.filter((row) => row.receipt_id === params[0]);
    if (sql.includes('WHERE idempotency_key=?')) return rows.filter((row) => row.idempotency_key === params[0]);
    if (sql.includes("receipt_type='final'") && sql.includes('ORDER BY revision DESC LIMIT 1')) {
      const [tenantId, projectId, artifactId] = params;
      return rows.filter((row) => row.tenant_id === tenantId && row.project_id === projectId
        && row.artifact_id === artifactId && row.receipt_type === 'final')
        .sort((a, b) => Number(b.revision) - Number(a.revision)).slice(0, 1);
    }
    if (sql.includes('AND revision=?')) {
      const [tenantId, projectId, artifactId, revision] = params;
      return rows.filter((row) => row.tenant_id === tenantId && row.project_id === projectId
        && row.artifact_id === artifactId && Number(row.revision) === Number(revision));
    }
    return undefined;
  }
  if (sql.includes('SELECT idempotency_key FROM delivery_final_receipts WHERE issuance_key=?')) {
    return fullReceiptRows(state).filter((row) => row.issuance_key === params[0])
      .map((row) => ({ idempotency_key: row.idempotency_key }));
  }
  if (sql.includes('SELECT receipt_id FROM delivery_final_receipts') && sql.includes('AND revision=?')) {
    const [tenantId, projectId, artifactId, revision] = params;
    return fullReceiptRows(state).filter((row) => row.tenant_id === tenantId && row.project_id === projectId
      && row.artifact_id === artifactId && Number(row.revision) === Number(revision))
      .map((row) => ({ receipt_id: row.receipt_id }));
  }
  return undefined;
}

/** 写语句形状：返回命令结果（changes/rowCount）；未命中返回 undefined。 */
export function receiptStoreCommand(
  sql: string,
  params: readonly unknown[],
  state: object,
): unknown | undefined {
  if (sql.includes('INSERT INTO delivery_final_receipts(')) {
    const row: Record<string, unknown> = {};
    RECEIPT_COLUMN_NAMES.forEach((column, index) => { row[column] = params[index]; });
    const rows = fullReceiptRows(state);
    if (rows.some((item) => item.idempotency_key === row.idempotency_key)) {
      throw duplicate('delivery_final_receipts_idempotency_key_key');
    }
    if (rows.some((item) => item.issuance_key === row.issuance_key)) {
      throw duplicate('delivery_final_receipts_issuance_key_key');
    }
    if (rows.some((item) => item.tenant_id === row.tenant_id && item.project_id === row.project_id
      && item.artifact_id === row.artifact_id && Number(item.revision) === Number(row.revision))) {
      throw duplicate('delivery_final_receipts_identity_uq');
    }
    receiptTable(state).push(row);
    return { changes: 1, rowCount: 1 };
  }
  if (sql.includes('INSERT INTO delivery_revision_allocations(')) {
    const row: Record<string, unknown> = {};
    ALLOCATION_COLUMN_NAMES.forEach((column, index) => { row[column] = params[index]; });
    const rows = receiptAux(state).allocations;
    if (rows.some((item) => item.tenant_id === row.tenant_id && item.project_id === row.project_id
      && item.artifact_id === row.artifact_id && Number(item.revision) === Number(row.revision))) {
      throw duplicate('delivery_revision_allocations_pkey');
    }
    if (rows.some((item) => item.idempotency_key === row.idempotency_key)) {
      throw duplicate('delivery_revision_allocations_idempotency_uq');
    }
    if (rows.some((item) => item.issuance_key === row.issuance_key)) {
      throw duplicate('delivery_revision_allocations_issuance_key_key');
    }
    if (rows.some((item) => item.receipt_id === row.receipt_id)) {
      throw duplicate('delivery_revision_allocations_receipt_id_key');
    }
    rows.push(row);
    return { changes: 1, rowCount: 1 };
  }
  if (sql.includes('INSERT INTO delivery_outbox(')) {
    const row = {
      outbox_event_id: params[0], aggregate_id: params[1], event_type: params[2], idempotency_key: params[3],
      payload: params[4], state: params[5], created_at: params[6], delivered_at: params[7],
    };
    const rows = receiptAux(state).outbox;
    if (rows.some((item) => item.idempotency_key === row.idempotency_key && item.event_type === row.event_type)) {
      return { changes: 0, rowCount: 0 };
    }
    rows.push(row);
    return { changes: 1, rowCount: 1 };
  }
  if (sql.includes('INSERT INTO delivery_eligibility(')) {
    return { changes: 0, rowCount: 0 };
  }
  if (sql.includes('UPDATE delivery_final_receipts SET state=?')) {
    const [to, previous, changedAt, revokedBy, reason, updatedAt, receiptId] = params;
    const row = fullReceiptRows(state).find((item) => item.receipt_id === receiptId);
    if (row === undefined || row.state !== 'ACTIVE') return { changes: 0, rowCount: 0 };
    Object.assign(row, {
      state: to, previous_state: previous, state_changed_at: changedAt, revoked_by: revokedBy,
      revoked_reason: reason, updated_at: updatedAt,
    });
    return { changes: 1, rowCount: 1 };
  }
  return undefined;
}
