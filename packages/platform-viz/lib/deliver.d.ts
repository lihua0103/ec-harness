import { type AcceptanceRecord, type PairResult } from './accept.js';
import { type Bundle } from './spec.js';
import { type ArtifactExecution } from './artifacts.js';
export interface DeliveryFile {
    name: string;
    sha256: string;
    bytes: number;
}
export interface DeliveryManifest {
    schemaVersion: 2;
    deliveryId: string;
    primaryPage: string;
    pageId: string;
    createdAt: string;
    specDigest: string;
    result: 'pass' | 'fail';
    files: DeliveryFile[];
    note: string;
}
export interface DeliveryContent {
    files: Array<{
        name: string;
        content: Buffer;
    }>;
    acceptance: AcceptanceRecord;
    digest: string;
}
export interface DeliveryOptions {
    primaryPage?: {
        name: string;
        content: string | Buffer;
    };
    signal?: AbortSignal;
    execution?: ArtifactExecution;
    /** Trusted test instrumentation only; never expose to model arguments. No post-commit hook. */
    faultInjector?: (event: {
        phase: 'before-write' | 'after-write' | 'before-verify' | 'before-publish';
        staging: string;
        name?: string;
    }) => void | Promise<void>;
}
export interface SealedDelivery {
    directory: string;
    manifestPath: string;
    pagePath: string;
    manifest: DeliveryManifest;
}
export declare function deliveryContent(bundle: Bundle, pairs?: PairResult[]): DeliveryContent;
export declare function sha256(buffer: Buffer): string;
export declare function sealDelivery(root: string, bundle: Bundle, pairs?: PairResult[], createdAt?: string, options?: DeliveryOptions): Promise<SealedDelivery>;
/**
 * Only published directories are consumable. Reject legacy, partial and tampered deliveries.
 * manifest.json describes every content file, excluding itself to avoid self-reference.
 * This is an integrity consistency check, not authentication: an attacker able to rewrite
 * both content and manifest can forge matching hashes. No concurrent hostile filesystem
 * writer is assumed; lstat/read is not a race-free no-follow capability on all platforms.
 */
export declare function verifyDelivery(directory: string, options?: {
    signal?: AbortSignal;
}): Promise<DeliveryManifest>;
