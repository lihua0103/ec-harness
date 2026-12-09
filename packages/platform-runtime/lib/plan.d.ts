export interface CapabilityRequirement {
    capabilityId: string;
    version: string;
}
export interface CapabilityProvider {
    capabilityId: string;
    version: string;
    pluginId: string;
    pluginVersion: string;
    artifactDigest: string;
    protocolVersion: string;
    inputSchemaVersion: string;
    outputSchemaVersion: string;
    dependencies: readonly CapabilityRequirement[];
}
/** A named contract fact (schema/role/view) fixed by version and content digest. */
export interface PlanContractRef {
    version: string;
    digest: string;
}
export interface ClinicalRolePlanSnapshot extends PlanContractRef {
    version: '1';
    roles: readonly {
        id: string;
        version: string;
        topics: readonly string[];
        capabilities: readonly string[];
        priority: number;
        guidance: string;
        provider: {
            pluginId: string;
            pluginVersion: string;
            agentVersion: string;
            manifestDigest: string;
        };
    }[];
    requirements: readonly {
        pluginId: string;
        id: string;
        version: string;
    }[];
}
export interface ReleaseIdentity {
    descriptorDigest: string;
    input?: PlanContractRef;
    roles?: PlanContractRef;
    clinicalRoles?: ClinicalRolePlanSnapshot;
    view?: PlanContractRef;
    /** v3 marker: the runtime bundle is recorded as environment metadata, not approval identity.
     *  Only the exact value `true` selects contract v3; any other identity-bearing release is v2. */
    environmentIndependent?: boolean;
}
export interface ApplicationRelease {
    appId: string;
    version: string;
    /** Release identity facts (R1). Present ⇒ plan contract v2; absent ⇒ the legacy v1 formula. */
    identity?: ReleaseIdentity;
    requiredCapabilities: readonly CapabilityRequirement[];
    providers: readonly CapabilityProvider[];
    runtimeBundleDigest: string;
}
export interface PlannedCapability extends CapabilityProvider {
    dependencies: CapabilityRequirement[];
}
export interface ExecutionPlan {
    appId: string;
    appVersion: string;
    runtimeBundleDigest: string;
    requirements: CapabilityRequirement[];
    capabilities: PlannedCapability[];
    planDigest: string;
    planContractVersion?: '2' | '3';
    descriptorDigest?: string;
    input?: PlanContractRef | null;
    roles?: PlanContractRef | null;
    clinicalRoles?: ClinicalRolePlanSnapshot;
    view?: PlanContractRef | null;
}
export declare class PlanError extends Error {
    readonly code: string;
    constructor(code: string, message?: string);
}
/** Resolve every requirement and each provider's transitive dependencies to exactly one provider. */
export declare function resolveExecutionPlan(release: ApplicationRelease): ExecutionPlan;
/** Startup check: the plan in hand must be exactly the one this release resolves to, not merely carry
 *  the same digest field. A tampered capability list or dependency set is rejected. The plan
 *  contract format is detected on both sides: a release with identity facts must verify against a
 *  v2 or v3 plan (environmentIndependent selects v3), a legacy release against a v1 plan; mixing
 *  formats is a digest mismatch. */
export declare function assertPlanMatchesRelease(release: ApplicationRelease, plan: ExecutionPlan): void;
