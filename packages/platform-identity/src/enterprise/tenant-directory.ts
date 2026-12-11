/** Tenant directory logic (ENT-01, PRJ-09, PRJ-10).
 *
 *  Maps enterprises, organization units, sponsors, projects and cost centers into controlled
 *  identity domains, and keeps the lifecycle (enable, transfer, revoke, disable, export,
 *  delete) versioned with a responsible post and a reason per change. Also carries explicit
 *  external project-id bindings whose history is preserved, and workspace registrations bound
 *  to a real directory and node — re-registering a workspace never moves a historical Work's
 *  owner. Pure registry objects and decisions; no real directory is contacted. */
import { IdentityError } from '../errors.ts';

export type TenantChangeOp = 'enable' | 'transfer' | 'revoke' | 'disable' | 'export' | 'delete';

export const TENANT_CHANGE_OPS: readonly TenantChangeOp[] = [
  'enable',
  'transfer',
  'revoke',
  'disable',
  'export',
  'delete',
];

export interface TenantRegistration {
  tenantId: string;
  owner: string;
  dataClassification: string;
  region: string;
  budget: number;
  authorizationSource: string;
}

/** What a caller may hand to registerTenant; completeness is checked at runtime, never defaulted. */
export type TenantRegistrationInput = { [K in keyof TenantRegistration]?: unknown };

export interface TenantRecord extends TenantRegistration {
  version: number;
}

export interface TenantChangeRequest {
  op: TenantChangeOp;
  tenantId: string;
  responsible: string;
  reason: string;
}

export interface TenantAuditEntry {
  tenantId: string;
  op: TenantChangeOp;
  version: number;
  responsible: string;
  reason: string;
}

export interface ExternalProjectBinding {
  tenantId: string;
  projectId: string;
  externalId: string;
}

export interface WorkspaceRecord {
  tenantId: string;
  projectId: string;
  directory: string;
  node: string;
  /** Epoch ms: Works created at or after this moment belong to this workspace. */
  effectiveFrom: number;
}

/** In-memory registry state; the exported functions below are the only write/read paths. */
export interface TenantDirectory {
  readonly putTenant: (record: TenantRecord) => void;
  readonly tenantByName: (tenantId: string) => TenantRecord | undefined;
  readonly appendAudit: (entry: TenantAuditEntry) => void;
  readonly auditTrail: () => readonly TenantAuditEntry[];
  readonly addBinding: (binding: ExternalProjectBinding) => void;
  readonly bindingsOf: (tenantId: string, projectId: string) => readonly ExternalProjectBinding[];
  readonly addWorkspace: (record: WorkspaceRecord) => void;
  readonly workspacesOf: (tenantId: string, projectId: string) => readonly WorkspaceRecord[];
}

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isFiniteBudget = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Create an empty tenant directory. */
export function createTenantDirectory(): TenantDirectory {
  const tenants = new Map<string, TenantRecord>();
  const audit: TenantAuditEntry[] = [];
  const bindings: ExternalProjectBinding[] = [];
  const workspaces: WorkspaceRecord[] = [];
  return {
    putTenant: (record): void => {
      tenants.set(record.tenantId, record);
    },
    tenantByName: (tenantId) => tenants.get(tenantId),
    appendAudit: (entry): void => {
      audit.push(entry);
    },
    auditTrail: () => audit,
    addBinding: (binding): void => {
      bindings.push(binding);
    },
    addWorkspace: (record): void => {
      workspaces.push(record);
    },
    bindingsOf: (tenantId, projectId) =>
      bindings.filter((binding) => binding.tenantId === tenantId && binding.projectId === projectId),
    workspacesOf: (tenantId, projectId) =>
      workspaces.filter((record) => record.tenantId === tenantId && record.projectId === projectId),
  };
}

/** Register a tenant; all six fields (id, owner, data classification, region, budget,
 *  authorization source) must be present — anything missing is `TENANT_REGISTRATION_INCOMPLETE`,
 *  never defaulted. A duplicate tenant id is refused. */
export function registerTenant(dir: TenantDirectory, tenant: TenantRegistrationInput): TenantRecord {
  const tenantId = tenant.tenantId;
  const owner = tenant.owner;
  const dataClassification = tenant.dataClassification;
  const region = tenant.region;
  const budget = tenant.budget;
  const authorizationSource = tenant.authorizationSource;
  if (
    !isNonEmptyString(tenantId) ||
    !isNonEmptyString(owner) ||
    !isNonEmptyString(dataClassification) ||
    !isNonEmptyString(region) ||
    !isFiniteBudget(budget) ||
    !isNonEmptyString(authorizationSource)
  ) {
    throw new IdentityError('TENANT_REGISTRATION_INCOMPLETE', 'all six fields are required');
  }
  if (dir.tenantByName(tenantId) !== undefined) {
    throw new IdentityError('TENANT_ALREADY_REGISTERED', tenantId);
  }
  const record: TenantRecord = { tenantId, owner, dataClassification, region, budget, authorizationSource, version: 1 };
  dir.putTenant(record);
  return record;
}

/** Apply a lifecycle change; every accepted change bumps the tenant's version by one and appends
 *  an audit entry carrying that version, the responsible post and the reason. */
export function applyTenantChange(dir: TenantDirectory, change: TenantChangeRequest): TenantRecord {
  const tenantId = change.tenantId;
  const responsible = change.responsible;
  const reason = change.reason;
  if (!TENANT_CHANGE_OPS.includes(change.op)) throw new IdentityError('TENANT_CHANGE_INVALID', 'op');
  if (!isNonEmptyString(tenantId) || !isNonEmptyString(responsible) || !isNonEmptyString(reason)) {
    throw new IdentityError('TENANT_CHANGE_INVALID', 'tenantId/responsible/reason');
  }
  const current = dir.tenantByName(tenantId);
  if (current === undefined) throw new IdentityError('TENANT_NOT_REGISTERED', tenantId);
  const updated: TenantRecord = { ...current, version: current.version + 1 };
  dir.putTenant(updated);
  dir.appendAudit({ tenantId, op: change.op, version: updated.version, responsible, reason });
  return updated;
}

/** Current tenant record, or undefined when the id was never registered. */
export function tenantRecord(dir: TenantDirectory, tenantId: string): TenantRecord | undefined {
  const record = dir.tenantByName(tenantId);
  return record === undefined ? undefined : { ...record };
}

/** Lifecycle audit trail across all tenants, oldest first: version, responsible post, reason. */
export function tenantAuditTrail(dir: TenantDirectory): readonly TenantAuditEntry[] {
  return dir.auditTrail().map((entry) => ({ ...entry }));
}

/** Composite key binding `id` of `kind` into its tenant's identity domain; two tenants never
 *  share a key for same-named objects. */
export function tenantScopedKey(tenantId: string, kind: string, id: string): string {
  if (!isNonEmptyString(tenantId) || !isNonEmptyString(kind) || !isNonEmptyString(id)) {
    throw new IdentityError('TENANT_SCOPE_KEY_INVALID', 'tenantId/kind/id');
  }
  return JSON.stringify([tenantId, kind, id]);
}

/** Explicitly bind a project to its enterprise-directory external id (PRJ-09); earlier bindings
 *  stay in the history and remain queryable. */
export function bindExternalProjectId(
  dir: TenantDirectory,
  binding: { tenantId: string; projectId: string; externalId: string },
): ExternalProjectBinding {
  if (
    !isNonEmptyString(binding.tenantId) ||
    !isNonEmptyString(binding.projectId) ||
    !isNonEmptyString(binding.externalId)
  ) {
    throw new IdentityError('EXTERNAL_PROJECT_BINDING_INVALID', 'tenantId/projectId/externalId');
  }
  if (dir.tenantByName(binding.tenantId) === undefined) {
    throw new IdentityError('TENANT_NOT_REGISTERED', binding.tenantId);
  }
  const record: ExternalProjectBinding = { ...binding };
  dir.addBinding(record);
  return record;
}

/** All external-id bindings of a project, oldest first; the last entry is the current one. */
export function externalProjectBindings(
  dir: TenantDirectory,
  tenantId: string,
  projectId: string,
): readonly ExternalProjectBinding[] {
  return dir.bindingsOf(tenantId, projectId).map((binding) => ({ ...binding }));
}

/** Register a workspace bound to a real directory and node (PRJ-10). `effectiveFrom` defaults to
 *  the registration moment; earlier workspace records are kept, so re-registering never moves a
 *  historical Work's owner. */
export function registerWorkspace(
  dir: TenantDirectory,
  workspace: { tenantId: string; projectId: string; directory: string; node: string; effectiveFrom?: number },
): WorkspaceRecord {
  if (
    !isNonEmptyString(workspace.tenantId) ||
    !isNonEmptyString(workspace.projectId) ||
    !isNonEmptyString(workspace.directory) ||
    !isNonEmptyString(workspace.node)
  ) {
    throw new IdentityError('WORKSPACE_REGISTRATION_INVALID', 'tenantId/projectId/directory/node');
  }
  if (dir.tenantByName(workspace.tenantId) === undefined) {
    throw new IdentityError('TENANT_NOT_REGISTERED', workspace.tenantId);
  }
  const effectiveFrom = workspace.effectiveFrom ?? Date.now();
  if (!Number.isFinite(effectiveFrom)) {
    throw new IdentityError('WORKSPACE_REGISTRATION_INVALID', 'effectiveFrom');
  }
  const record: WorkspaceRecord = {
    tenantId: workspace.tenantId,
    projectId: workspace.projectId,
    directory: workspace.directory,
    node: workspace.node,
    effectiveFrom,
  };
  dir.addWorkspace(record);
  return record;
}

/** The workspace owning a Work created at `workCreatedAt`: the latest record whose
 *  `effectiveFrom` is at or before that moment, or undefined if none reaches back that far. */
export function owningWorkspace(
  dir: TenantDirectory,
  tenantId: string,
  projectId: string,
  workCreatedAt: number,
): WorkspaceRecord | undefined {
  let owner: WorkspaceRecord | undefined;
  for (const record of dir.workspacesOf(tenantId, projectId)) {
    if (record.effectiveFrom <= workCreatedAt) owner = record;
  }
  return owner === undefined ? undefined : { ...owner };
}
