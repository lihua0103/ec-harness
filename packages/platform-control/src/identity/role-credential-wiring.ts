/** 角色级短期凭据接线（ISO-03 / ROL-03）：控制面在 worker 拉起前按 Run 与角色签发凭据，
 *  凭据只以「引用」进入审计与 attempt 证据（不含签名正文），执行侧凭引用向本层校验。
 *  签发/校验能力在 platform-runtime/credential；本文件只做装配、派发期派生与引用登记，
 *  不改执行器与派发主逻辑。 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  RoleCredentialError,
  assertDataVisible,
  assertToolAllowed,
  issueRoleCredential,
  verifyRoleCredential,
  type RegisteredLaunch,
  type RoleCredential,
  type RoleCredentialPayload,
  type RoleCredentialRequest,
  type RoleCredentialSigner,
  type RoleCredentialVerification,
} from '@ec-clinical/platform-runtime';

/** 控制面签发的凭据受众：执行侧工具网关。 */
export const ROLE_CREDENTIAL_AUDIENCE = 'tool-gateway';
/** 控制面自身作为签发者与服务主体。 */
export const ROLE_CREDENTIAL_ISSUER = 'platform-control';
export const ROLE_CREDENTIAL_SUBJECT_SERVICE = 'clinical-dsh';
/** 短期凭据默认时效（5 分钟）：派发前签发，执行侧用完即弃。 */
export const ROLE_CREDENTIAL_DEFAULT_TTL_MS = 5 * 60 * 1000;
/** 单张凭据时效上限（15 分钟），超过即拒，避免退化成长期凭据。 */
export const ROLE_CREDENTIAL_MAX_TTL_MS = 15 * 60 * 1000;
/** 派发时已知的 Run 生命周期上界（30 分钟）：部署暂无 Run 截止时间字段，按此窗口取上界；
 *  凭据时效仍受 ttlMs 双上限约束，严格短于该窗口。 */
export const ROLE_CREDENTIAL_RUN_LIFECYCLE_MS = 30 * 60 * 1000;

/** 凭据引用：可以落审计/attempt 的非敏感投影，刻意不含 signature 与任何明文令牌。 */
export interface RoleCredentialRef {
  readonly credentialId: string;
  readonly runId: string;
  readonly roleRef: string;
  readonly launchId: string;
  readonly fencingToken: number;
  readonly leaseEpoch: number;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly actions: readonly string[];
  readonly dataVisibility: readonly string[];
}

/** 签发输入：Run/角色/工具面/数据面/租户与 launch 身份；ttlMs 缺省取默认短期时效。 */
export interface IssueRoleCredentialInput {
  readonly runId: string;
  readonly roleRef: string;
  readonly toolSurface: readonly string[];
  readonly dataVisibility: readonly string[];
  readonly initiator: { readonly id: string; readonly grants: readonly string[] };
  readonly tenant: { readonly orgId: string; readonly region: string; readonly projectId: string };
  readonly launch: { readonly launchId: string; readonly fencingToken: number; readonly leaseEpoch: number };
  readonly grantRef: string;
  readonly runEndsAt: string;
  readonly now: string;
  readonly ttlMs?: number;
}

/** 接线层构造参数：签名算法由调用方注入；默认受众/签发者/时效可按部署覆盖。 */
export interface RoleCredentialWiringOptions {
  readonly signer: RoleCredentialSigner;
  readonly verifySignature: (credential: RoleCredential) => boolean;
  readonly audience?: string;
  readonly issuer?: string;
  readonly subjectService?: string;
  readonly defaultTtlMs?: number;
  readonly maxTtlMs?: number;
}

interface StoredCredential {
  readonly credential: RoleCredential;
  readonly runId: string;
}

/** 凭据接线层：签发后按 credentialId 登记，校验只接受本层签发过的引用。 */
export class RoleCredentialWiring {
  private readonly stored = new Map<string, StoredCredential>();
  private readonly signer: RoleCredentialSigner;
  private readonly verifySignature: (credential: RoleCredential) => boolean;
  private readonly audience: string;
  private readonly issuer: string;
  private readonly subjectService: string;
  private readonly defaultTtlMs: number;
  private readonly maxTtlMs: number;

  constructor(options: RoleCredentialWiringOptions) {
    this.signer = options.signer;
    this.verifySignature = options.verifySignature;
    this.audience = options.audience ?? ROLE_CREDENTIAL_AUDIENCE;
    this.issuer = options.issuer ?? ROLE_CREDENTIAL_ISSUER;
    this.subjectService = options.subjectService ?? ROLE_CREDENTIAL_SUBJECT_SERVICE;
    this.defaultTtlMs = options.defaultTtlMs ?? ROLE_CREDENTIAL_DEFAULT_TTL_MS;
    this.maxTtlMs = options.maxTtlMs ?? ROLE_CREDENTIAL_MAX_TTL_MS;
  }

  /** 签发：时效取 min(now+ttlMs, runEndsAt)，超过 Run 生命周期或时效上限即拒；
   *  成功返回不含签名的引用，凭据正文只留在本层。 */
  issue(input: IssueRoleCredentialInput): RoleCredentialRef {
    const ttlMs = input.ttlMs ?? this.defaultTtlMs;
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > this.maxTtlMs) {
      throw new RoleCredentialError('ROLE_CREDENTIAL_TTL_TOO_LONG', `凭据时效 ${ttlMs}ms 超过上限 ${this.maxTtlMs}ms`);
    }
    const issuedMs = Date.parse(input.now);
    const runEndMs = Date.parse(input.runEndsAt);
    const expiresMs = Math.min(issuedMs + ttlMs, runEndMs);
    if (Number.isNaN(issuedMs) || Number.isNaN(runEndMs) || !(expiresMs > issuedMs)) {
      throw new RoleCredentialError('ROLE_CREDENTIAL_INVALID', 'Run 生命周期已结束，拒绝签发短期凭据');
    }
    const credentialId = `rolecred-${input.runId}-${randomUUID()}`;
    const request: RoleCredentialRequest = {
      version: 1,
      issuer: this.issuer,
      audience: this.audience,
      subjectService: this.subjectService,
      orgId: input.tenant.orgId,
      region: input.tenant.region,
      projectId: input.tenant.projectId,
      issuedAt: input.now,
      expiresAt: new Date(expiresMs).toISOString(),
      runEndsAt: input.runEndsAt,
      maxTtlMs: this.maxTtlMs,
      grantRef: input.grantRef,
      credentialId,
      initiator: { id: input.initiator.id, grants: [...input.initiator.grants] },
      role: {
        ref: input.roleRef,
        toolSurface: [...input.toolSurface],
        dataVisibility: [...input.dataVisibility],
      },
      runId: input.runId,
      leaseEpoch: input.launch.leaseEpoch,
      launchRef: { launchId: input.launch.launchId, fencingToken: input.launch.fencingToken },
    };
    const credential = issueRoleCredential(request, this.signer);
    this.stored.set(credentialId, { credential, runId: input.runId });
    return Object.freeze({
      credentialId,
      runId: credential.runId,
      roleRef: credential.roleRef,
      launchId: credential.launchRef.launchId,
      fencingToken: credential.launchRef.fencingToken,
      leaseEpoch: credential.leaseEpoch,
      issuedAt: credential.issuedAt,
      expiresAt: credential.expiresAt,
      actions: [...credential.actions],
      dataVisibility: [...credential.dataVisibility],
    });
  }

  /** 执行侧校验入口：签名 → 受众 → 时效 → launch(runId/launchId/fencingToken) → epoch。
   *  非本层签发的引用直接拒（未知凭据）。 */
  verify(credentialId: string, options: { readonly now: string; readonly launch: RegisteredLaunch }): RoleCredentialVerification {
    const credential = this.credentialOf(credentialId);
    return verifyRoleCredential(credential, {
      now: options.now,
      verifySignature: this.verifySignature,
      expectedAudience: this.audience,
      launch: options.launch,
    });
  }

  /** 工具执行前校验：工具不在凭据 actions 内即抛 TOOL_NOT_GRANTED。 */
  assertTool(credentialId: string, toolName: string): void {
    assertToolAllowed(this.credentialOf(credentialId), toolName);
  }

  /** 数据读取前校验：scope 不在凭据数据可见面内即抛 DATA_SCOPE_NOT_VISIBLE。 */
  assertData(credentialId: string, scope: string): void {
    assertDataVisible(this.credentialOf(credentialId), scope);
  }

  /** 释放一个 Run 的全部凭据登记（终态或派发失败后清理）。 */
  releaseRun(runId: string): void {
    for (const [credentialId, entry] of this.stored) {
      if (entry.runId === runId) this.stored.delete(credentialId);
    }
  }

  private credentialOf(credentialId: string): RoleCredential {
    const entry = this.stored.get(credentialId);
    if (!entry) throw new RoleCredentialError('ROLE_CREDENTIAL_UNKNOWN', '凭据不由本控制面签发或已释放');
    return entry.credential;
  }
}

/** 服务身份轮换结果：current 为接替凭据；previous 是按交叠点截断并重签的旧凭据（credentialId
 *  不变）；previousValidUntil 是旧凭据可继续校验的最后时刻（含）。 */
export interface RoleCredentialRotation {
  readonly current: RoleCredential;
  readonly previous: RoleCredential;
  readonly previousValidUntil: string;
}

export interface RotateRoleCredentialOptions {
  /** 轮换发生的时刻：必须落在旧凭据有效期内。 */
  readonly now: string;
  /** 与签发同一签名器：截断旧凭据的 expiresAt 后需要重签，签名正文不落审计。 */
  readonly sign: RoleCredentialSigner;
}

/** 轮换服务身份凭据：新凭据必须同角色/受众/服务主体/签发者且换了 credentialId，生效时间落在
 *  旧凭据到期前的交叠窗口内；旧凭据截断到交叠点后重签。交叠点前两版都能校验，之后旧凭据按
 *  过期拒绝，新凭据接管。任一前置不满足即抛 ROLE_CREDENTIAL_ROTATION_*。 */
export function rotateRoleCredential(
  previous: RoleCredential,
  next: RoleCredential,
  options: RotateRoleCredentialOptions,
): RoleCredentialRotation {
  if (previous.roleRef !== next.roleRef || previous.audience !== next.audience
    || previous.subjectService !== next.subjectService || previous.issuer !== next.issuer) {
    throw new RoleCredentialError('ROLE_CREDENTIAL_ROTATION_MISMATCH', '轮换凭据的角色/受众/服务主体/签发者必须一致');
  }
  if (previous.credentialId === next.credentialId) {
    throw new RoleCredentialError('ROLE_CREDENTIAL_ROTATION_MISMATCH', '轮换必须使用新的 credentialId');
  }
  const nowMs = Date.parse(options.now);
  const previousIssuedMs = Date.parse(previous.issuedAt);
  const previousExpiresMs = Date.parse(previous.expiresAt);
  const nextIssuedMs = Date.parse(next.issuedAt);
  const nextExpiresMs = Date.parse(next.expiresAt);
  if ([nowMs, previousIssuedMs, previousExpiresMs, nextIssuedMs, nextExpiresMs].some((ms) => Number.isNaN(ms))) {
    throw new RoleCredentialError('ROLE_CREDENTIAL_INVALID', '轮换时刻与凭据时效必须是可解析的 UTC 时间');
  }
  if (nowMs < previousIssuedMs || nowMs > previousExpiresMs) {
    throw new RoleCredentialError('ROLE_CREDENTIAL_ROTATION_WINDOW', '轮换时刻不在旧凭据有效期内');
  }
  if (!(nextIssuedMs > previousIssuedMs && nextIssuedMs < previousExpiresMs) || !(nextExpiresMs > nextIssuedMs)) {
    throw new RoleCredentialError('ROLE_CREDENTIAL_ROTATION_WINDOW', '新凭据生效时间必须落在旧凭据到期前的交叠窗口内');
  }
  const { signature: _signature, ...payload } = previous;
  const truncated: RoleCredentialPayload = { ...payload, expiresAt: next.issuedAt };
  const previousTruncated: RoleCredential = { ...truncated, signature: options.sign(truncated) };
  return Object.freeze({ current: next, previous: previousTruncated, previousValidUntil: next.issuedAt });
}

/** 默认签名：HMAC-SHA256，密钥进程内随机生成、不落盘不外传；验签按同一载荷重算。 */
const DEFAULT_KEY = randomBytes(32);
const defaultSigner: RoleCredentialSigner = (payload: RoleCredentialPayload): string =>
  createHmac('sha256', DEFAULT_KEY).update(JSON.stringify(payload)).digest('hex');
const defaultVerifySignature = (credential: RoleCredential): boolean => {
  const { signature, ...payload } = credential;
  return signature === defaultSigner(payload);
};

let defaultWiring: RoleCredentialWiring | undefined;
/** 控制面进程内的默认接线层：签发与执行侧校验共用同一登记表。 */
export function defaultRoleCredentialWiring(): RoleCredentialWiring {
  defaultWiring ??= new RoleCredentialWiring({ signer: defaultSigner, verifySignature: defaultVerifySignature });
  return defaultWiring;
}

/** 派发期派生：从 Run 冻结的角色选角/队形身份取 roleRef，从计划能力取工具面与授权，
 *  租户范围取 Run 知识绑定或主体；未配置时用 'default'（与既有租户缺省一致）。 */
export interface DispatchCredentialSource {
  readonly run: {
    readonly runId: string;
    readonly clinicalRoleSelection?: { readonly roles?: readonly { readonly id: string }[] };
    readonly context?: unknown;
    readonly knowledge?: { readonly projectId?: string; readonly orgId?: string; readonly region?: string };
  };
  readonly app: {
    readonly plan: {
      readonly appId: string;
      readonly capabilities: readonly { readonly capabilityId: string }[];
      readonly clinicalRoles?: { readonly roles: readonly { readonly id: string; readonly capabilities: readonly string[] }[] };
    };
  };
  readonly principal: { readonly actorId: string; readonly orgId?: string; readonly region?: string };
  readonly launchId: string;
  readonly fencingToken: number;
  readonly leaseEpoch: number;
  readonly now: string;
  readonly ttlMs?: number;
}

export function deriveDispatchCredentialInput(source: DispatchCredentialSource): IssueRoleCredentialInput {
  const formationRole = (source.run.context as { formation?: { roleId?: unknown } } | undefined)?.formation?.roleId;
  const roleRef = (typeof formationRole === 'string' ? formationRole : undefined)
    ?? source.run.clinicalRoleSelection?.roles?.[0]?.id
    ?? 'role:default';
  const role = source.app.plan.clinicalRoles?.roles.find((candidate) => candidate.id === roleRef);
  const grants = source.app.plan.capabilities.map((capability) => capability.capabilityId);
  const toolSurface = role?.capabilities ?? grants;
  const knowledge = source.run.knowledge;
  const projectId = knowledge?.projectId ?? 'default';
  const orgId = source.principal.orgId ?? knowledge?.orgId ?? 'default';
  const region = source.principal.region ?? knowledge?.region ?? 'default';
  const nowMs = Date.parse(source.now);
  return {
    runId: source.run.runId,
    roleRef,
    toolSurface,
    dataVisibility: [...new Set([projectId, orgId, region])],
    initiator: { id: source.principal.actorId, grants },
    tenant: { orgId, region, projectId },
    launch: { launchId: source.launchId, fencingToken: source.fencingToken, leaseEpoch: source.leaseEpoch },
    grantRef: `grant:${source.principal.actorId}`,
    runEndsAt: new Date(nowMs + ROLE_CREDENTIAL_RUN_LIFECYCLE_MS).toISOString(),
    now: source.now,
    ...(source.ttlMs !== undefined ? { ttlMs: source.ttlMs } : {}),
  };
}

/** 派发路径入口：用默认接线层签发，返回可落审计的引用（不含签名）。 */
export function issueDispatchCredential(input: IssueRoleCredentialInput): RoleCredentialRef {
  return defaultRoleCredentialWiring().issue(input);
}

/** 执行侧按引用校验（签名/受众/时效/launch/epoch）。 */
export function verifyDispatchCredential(
  credentialId: string,
  options: { readonly now: string; readonly launch: RegisteredLaunch },
): RoleCredentialVerification {
  return defaultRoleCredentialWiring().verify(credentialId, options);
}

/** 执行侧工具面校验：不在凭据 actions 内即拒。 */
export function assertDispatchTool(credentialId: string, toolName: string): void {
  defaultRoleCredentialWiring().assertTool(credentialId, toolName);
}

/** 执行侧数据面校验：不在凭据 dataVisibility 内即拒。 */
export function assertDispatchData(credentialId: string, scope: string): void {
  defaultRoleCredentialWiring().assertData(credentialId, scope);
}

/** 释放一个 Run 的凭据登记。 */
export function releaseRunCredentials(runId: string): void {
  defaultRoleCredentialWiring().releaseRun(runId);
}
