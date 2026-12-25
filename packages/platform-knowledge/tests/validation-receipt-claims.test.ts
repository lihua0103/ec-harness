/** AXREC1：V02 跨进程回执激活必须与 V01 同口径核验声明检查（claimChecks.valid）。
 *  使用真实 validateWithReceipt + createValidationRequest/createValidationReceipt 走完整回执路径；
 *  覆盖合法声明检查激活、遗漏/未知用例/未声明声明/重复声明阻断，以及无声明检查的旧语义不变。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateWithReceipt, type ValidationDeps } from "../src/validation.js";
import {
  caseSetDigest,
  createValidationReceipt,
  createValidationRequest,
  validatorDigest,
} from "../src/validation-protocol.js";
import { digest } from "../src/schema.js";
import type { KnowledgeContext, KnowledgeRecord, ValidationSuite } from "../src/schema.js";
import type { KnowledgeStore } from "../src/store.js";

const ID = "k-1";
const REV = 3;
const DIGEST = "a".repeat(64);
const PLUGIN = "plug";
const VALIDATOR = "val-1";
const EXECUTOR = "exec-1";

interface ClaimCheck {
  claimId: string;
  claim: string;
  checkType: string;
  caseIds: readonly string[];
}

interface HarnessOptions {
  claims: readonly string[];
  coveredClaims?: readonly string[];
  claimChecks?: readonly ClaimCheck[];
  claimChecksPresent?: boolean;
}

function harness(options: HarnessOptions) {
  const coveredClaims = options.coveredClaims ?? options.claims;
  const cases = [
    { id: "c-pos", group: "positive", expected: { ok: true } },
    { id: "c-neg", group: "negative", expected: { ok: false } },
    { id: "c-bnd", group: "boundary", expected: { ok: true } },
  ];
  const coverage: Record<string, unknown> = {
    knowledgeId: ID,
    candidateDigest: DIGEST,
    claims: [...coveredClaims],
    evidence: [],
  };
  if (options.claimChecksPresent === true || options.claimChecks !== undefined) {
    coverage.claimChecks = options.claimChecks ?? [];
  }
  const suite = {
    id: VALIDATOR,
    version: 1,
    knowledgeIds: [ID],
    cases,
    execute: async (_record: unknown, testCase: { expected: unknown }) => testCase.expected,
    coverage: [coverage],
  } as unknown as ValidationSuite;
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const receipts: Array<{ id: string; passed: boolean }> = [];
  const states: string[] = [];
  let state = "CANDIDATE";
  const record = {
    id: ID,
    knowledgeId: ID,
    revision: REV,
    contentDigest: DIGEST,
    scope: "plugin",
    state,
    kind: "insight",
    orgId: "org1",
    region: "r1",
    claims: [...options.claims],
    preconditions: ["pre"],
    counterexamples: ["ce"],
    sources: ["src"],
  } as unknown as KnowledgeRecord;
  const base: Record<string, unknown> = {
    transaction: (fn: () => void) => fn(),
    validation: (receiptId: string, _record: unknown, receipt: { passed: boolean }) => {
      receipts.push({ id: receiptId, passed: receipt.passed });
    },
    event: (_id: string, _rev: number, type: string, payload: Record<string, unknown>) => {
      events.push({ type, payload });
    },
    setState: (_id: string, _rev: number, next: string) => {
      state = next;
      states.push(next);
    },
    supersedeActive: () => {},
    receiptByDigest: () => undefined,
    receiptByRequest: () => undefined,
    learningCaseGet: () => undefined,
    learningCaseByKnowledgeId: () => [],
    optionalSnapshot: () => undefined,
    getConnection: () => ({ query: () => Object.assign([], { rows: [] }) }),
    decisionEvidenceGet: () => undefined,
    decisionEvidenceRetracted: () => false,
  };
  const store = new Proxy(base, {
    get(target, prop) {
      return prop in target ? target[prop] : () => [];
    },
  }) as unknown as KnowledgeStore;
  const deps: ValidationDeps = {
    get: (_ctx: KnowledgeContext, entryId: string, rev?: number) => {
      if (entryId !== ID) return undefined;
      if (rev !== undefined && rev !== REV) return undefined;
      return { ...record, state } as unknown as KnowledgeRecord;
    },
    suites: new Map([[`${PLUGIN}:${VALIDATOR}`, suite]]),
  };
  const context = { pluginId: PLUGIN, orgId: "org1", region: "r1" } as KnowledgeContext;
  const request = createValidationRequest({
    requestId: "req-1",
    actor: EXECUTOR,
    pluginId: PLUGIN,
    knowledgeId: ID,
    revision: REV,
    candidateDigest: DIGEST,
    validatorId: suite.id,
    validatorVersion: suite.version,
    validatorDigest: validatorDigest(suite),
    caseSetDigest: caseSetDigest(suite),
    executionEpoch: 1,
    issuedAt: "2026-01-01T00:00:00.000Z",
  });
  const results = cases.map((testCase) => ({
    id: testCase.id,
    group: testCase.group,
    passed: true,
    expectedDigest: digest(testCase.expected),
    actualDigest: digest(testCase.expected),
  }));
  const receipt = createValidationReceipt(request, EXECUTOR, results, {
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
    exit: { outcome: "COMPLETED", code: 0 },
  });
  return {
    run: () => validateWithReceipt(store, deps, context, ID, REV, request, receipt, [EXECUTOR]),
    events,
    receipts,
    states,
  };
}

test("AXREC1 V02 valid claimChecks: activates with CONTENT_CLAIMS", () => {
  const h = harness({
    claims: ["claim-1"],
    claimChecks: [{ claimId: "cc-1", claim: "claim-1", checkType: "assert", caseIds: ["c-pos"] }],
  });
  const out = h.run();
  assert.equal(out.state, "ACTIVE");
  assert.equal(out.validationScope, "CONTENT_CLAIMS");
  assert.deepEqual(h.states, ["ACTIVE"]);
});

test("AXREC1 V02 missing claim check for declared claim: not activated", () => {
  const h = harness({
    claims: ["claim-1", "claim-2"],
    claimChecks: [{ claimId: "cc-1", claim: "claim-1", checkType: "assert", caseIds: ["c-pos"] }],
  });
  const out = h.run();
  assert.equal(out.state, "CANDIDATE");
  assert.equal(out.validationScope, "TOOL_REGRESSION_ONLY");
  assert.deepEqual(h.states, []);
});

test("AXREC1 V02 claim check references unknown case: not activated", () => {
  const h = harness({
    claims: ["claim-1"],
    claimChecks: [{ claimId: "cc-1", claim: "claim-1", checkType: "assert", caseIds: ["c-unknown"] }],
  });
  const out = h.run();
  assert.equal(out.state, "CANDIDATE");
  assert.equal(out.validationScope, "TOOL_REGRESSION_ONLY");
  assert.deepEqual(h.states, []);
});

test("AXREC1 V02 claim check for undeclared claim: not activated", () => {
  const h = harness({
    claims: ["claim-1"],
    claimChecks: [
      { claimId: "cc-1", claim: "claim-1", checkType: "assert", caseIds: ["c-pos"] },
      { claimId: "cc-x", claim: "claim-x", checkType: "assert", caseIds: ["c-neg"] },
    ],
  });
  const out = h.run();
  assert.equal(out.state, "CANDIDATE");
  assert.equal(out.validationScope, "TOOL_REGRESSION_ONLY");
  assert.deepEqual(h.states, []);
});

test("AXREC1 V02 duplicate claim check: not activated", () => {
  const h = harness({
    claims: ["claim-1"],
    claimChecks: [
      { claimId: "cc-1", claim: "claim-1", checkType: "assert", caseIds: ["c-pos"] },
      { claimId: "cc-2", claim: "claim-1", checkType: "assert", caseIds: ["c-bnd"] },
    ],
  });
  const out = h.run();
  assert.equal(out.state, "CANDIDATE");
  assert.equal(out.validationScope, "TOOL_REGRESSION_ONLY");
  assert.deepEqual(h.states, []);
});

test("AXREC1 V02 empty claim check caseIds: not activated", () => {
  const h = harness({
    claims: ["claim-1"],
    claimChecks: [{ claimId: "cc-1", claim: "claim-1", checkType: "assert", caseIds: [] }],
  });
  const out = h.run();
  assert.equal(out.state, "CANDIDATE");
  assert.equal(out.validationScope, "TOOL_REGRESSION_ONLY");
  assert.deepEqual(h.states, []);
});

test("AXREC1 V02 no claimChecks: legacy semantics unchanged, activates", () => {
  const h = harness({ claims: ["claim-1"], claimChecksPresent: false });
  const out = h.run();
  assert.equal(out.state, "ACTIVE");
  assert.equal(out.validationScope, "CONTENT_CLAIMS");
  assert.deepEqual(h.states, ["ACTIVE"]);
});
