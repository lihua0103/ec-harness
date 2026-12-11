/** Transitional post-mapping regression (IDN-01): deployment-config parsing, post-holder
 *  resolution with expiry, and the days-remaining helper. In-memory only, no persistence. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { IdentityError } from '../src/index.ts';
import {
  mappingDaysRemaining,
  parseTransitionalPostMapping,
  postDirectoryFromMapping,
  resolvePostHolders,
  type TransitionalPostMapping,
} from '../src/enterprise/index.ts';

const NOW = Date.parse('2026-12-01T10:00:00Z');
const EXPIRES_AT = '2026-12-31T00:00:00Z';

const mapping: TransitionalPostMapping = {
  schema: 'dsh.post-mapping/1',
  transitional: true,
  expiresAt: EXPIRES_AT,
  source: 'deployment/posts.json',
  posts: [
    { postId: 'post-operator', holders: ['user-001', 'user-002'] },
    { postId: 'post-reviewer', holders: ['user-003'] },
  ],
};

const expiredMapping: TransitionalPostMapping = {
  ...mapping,
  expiresAt: '2026-11-30T00:00:00Z',
};

const code = (thrown: unknown): string => (thrown instanceof IdentityError ? thrown.code : 'NOT_IDENTITY_ERROR');

test('IDN-01: a well-formed deployment mapping parses unchanged', () => {
  assert.deepEqual(parseTransitionalPostMapping({ ...mapping }), mapping);
});

test('IDN-01: parser rejects non-object values and missing required fields', () => {
  assert.throws(() => parseTransitionalPostMapping(null), (e: unknown) => code(e) === 'POST_MAPPING_SHAPE_INVALID');
  const { source: _dropped, ...withoutSource } = mapping;
  assert.throws(
    () => parseTransitionalPostMapping(withoutSource),
    (e: unknown) => code(e) === 'POST_MAPPING_SHAPE_INVALID',
  );
});

test('IDN-01: parser rejects wrong schema and non-transitional documents', () => {
  assert.throws(
    () => parseTransitionalPostMapping({ ...mapping, schema: 'dsh.other/9' }),
    (e: unknown) => code(e) === 'POST_MAPPING_NOT_MARKED_TRANSITIONAL',
  );
  assert.throws(
    () => parseTransitionalPostMapping({ ...mapping, transitional: false }),
    (e: unknown) => code(e) === 'POST_MAPPING_NOT_MARKED_TRANSITIONAL',
  );
});

test('IDN-01: parser rejects a missing or non-ISO expiry date', () => {
  const { expiresAt: _dropped, ...withoutExpiry } = mapping;
  assert.throws(() => parseTransitionalPostMapping(withoutExpiry), (e: unknown) => code(e) === 'POST_MAPPING_EXPIRY_MISSING');
  assert.throws(
    () => parseTransitionalPostMapping({ ...mapping, expiresAt: 'not-a-date' }),
    (e: unknown) => code(e) === 'POST_MAPPING_EXPIRY_MISSING',
  );
});

test('IDN-01: parser rejects empty or duplicated post ids', () => {
  assert.throws(
    () => parseTransitionalPostMapping({ ...mapping, posts: [{ postId: '', holders: ['user-001'] }] }),
    (e: unknown) => code(e) === 'POST_MAPPING_POST_INVALID',
  );
  assert.throws(
    () =>
      parseTransitionalPostMapping({
        ...mapping,
        posts: [
          { postId: 'post-operator', holders: ['user-001'] },
          { postId: 'post-operator', holders: ['user-002'] },
        ],
      }),
    (e: unknown) => code(e) === 'POST_MAPPING_POST_INVALID',
  );
});

test('IDN-01: parser rejects empty holder lists, empty names and duplicates', () => {
  assert.throws(
    () => parseTransitionalPostMapping({ ...mapping, posts: [{ postId: 'p', holders: [] }] }),
    (e: unknown) => code(e) === 'POST_MAPPING_HOLDER_INVALID',
  );
  assert.throws(
    () => parseTransitionalPostMapping({ ...mapping, posts: [{ postId: 'p', holders: ['u1', ''] }] }),
    (e: unknown) => code(e) === 'POST_MAPPING_HOLDER_INVALID',
  );
  assert.throws(
    () => parseTransitionalPostMapping({ ...mapping, posts: [{ postId: 'p', holders: ['u1', 'u1'] }] }),
    (e: unknown) => code(e) === 'POST_MAPPING_HOLDER_INVALID',
  );
});

test('IDN-01: before expiry the mapping resolves the incumbents as transitional', () => {
  const resolution = resolvePostHolders({ kind: 'transitional', mapping }, 'post-operator', NOW);
  if (resolution.ok !== true) throw new Error('an unexpired post must resolve');
  assert.deepEqual(resolution.holders, {
    postId: 'post-operator',
    holders: ['user-001', 'user-002'],
    transitional: true,
    expiresAt: EXPIRES_AT,
  });
});

test('IDN-01: after expiry resolution refuses instead of routing automatically', () => {
  assert.deepEqual(resolvePostHolders({ kind: 'transitional', mapping: expiredMapping }, 'post-operator', NOW), {
    ok: false,
    code: 'POST_MAPPING_EXPIRED',
  });
});

test('IDN-01: a post outside the mapping is unknown, not empty', () => {
  assert.deepEqual(resolvePostHolders({ kind: 'transitional', mapping }, 'post-audit', NOW), {
    ok: false,
    code: 'POST_UNKNOWN',
  });
});

test('IDN-01: an enterprise source answers verbatim with transitional false', () => {
  const resolution = resolvePostHolders({ kind: 'enterprise', fetchHolders: () => ['user-009'] }, 'post-operator', NOW);
  if (resolution.ok !== true) throw new Error('an enterprise post must resolve');
  assert.deepEqual(resolution.holders, { postId: 'post-operator', holders: ['user-009'], transitional: false });
  const empty = resolvePostHolders({ kind: 'enterprise', fetchHolders: () => [] }, 'post-operator', NOW);
  assert.deepEqual(empty, { ok: true, holders: { postId: 'post-operator', holders: [], transitional: false } });
});

test('IDN-01: an expired mapping produces no directory entries for automatic routing', () => {
  assert.deepEqual(postDirectoryFromMapping(mapping, NOW).map((post) => post.postId), ['post-operator', 'post-reviewer']);
  assert.deepEqual(postDirectoryFromMapping(expiredMapping, NOW), []);
});

test('IDN-01: days remaining rounds up and clamps to zero after expiry', () => {
  const tenDaysAhead = Date.parse('2026-12-11T00:00:00Z');
  const justUnderTenDays = Date.parse('2026-12-10T23:59:59Z');
  assert.equal(mappingDaysRemaining(mapping, tenDaysAhead), 20);
  assert.equal(mappingDaysRemaining(mapping, justUnderTenDays), 21);
  assert.equal(mappingDaysRemaining(mapping, NOW), 30);
  assert.equal(mappingDaysRemaining(mapping, Date.parse(EXPIRES_AT)), 0);
  assert.equal(mappingDaysRemaining(mapping, Date.parse('2027-01-01T00:00:00Z')), 0);
});
