import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  SHARED_SCOPES,
  guardSharedScopeChange,
  isSharedScopeWidening,
  isValidSharedScope,
  ledgerScopeField,
  normalizeSharedScope,
} from '../src/integration/shared-knowledge-scope.js';

test('the three shared scopes are recognized as valid', () => {
  assert.deepEqual([...SHARED_SCOPES], ['none', 'project', 'organization']);
  for (const scope of SHARED_SCOPES) assert.equal(isValidSharedScope(scope), true);
});

test('unknown scope strings and non-strings are rejected by the guard', () => {
  for (const value of ['shared', 'plugin', 'PROJECT ', 1, true, {}]) assert.equal(isValidSharedScope(value), false);
});

test('normalize keeps valid scopes, folds case and blank, and defaults to none', () => {
  assert.equal(normalizeSharedScope('project'), 'project');
  assert.equal(normalizeSharedScope('Organization'), 'organization');
  assert.equal(normalizeSharedScope(undefined), 'none');
  assert.equal(normalizeSharedScope(null), 'none');
  assert.equal(normalizeSharedScope('  '), 'none');
});

test('normalize rejects an invalid scope instead of falling back quietly', () => {
  assert.throws(() => normalizeSharedScope('shared'), (error) => {
    assert.ok(error instanceof PlatformError);
    return error.code === 'INTEGRATION_SHARED_SCOPE_INVALID';
  });
});

test('the ledger scope field is the normalized scope and is a fresh object', () => {
  assert.deepEqual(ledgerScopeField(undefined), { scope: 'none' });
  assert.deepEqual(ledgerScopeField(' Project '), { scope: 'project' });
  const first = ledgerScopeField('project');
  const second = ledgerScopeField('project');
  assert.notEqual(first, second);
  assert.throws(() => ledgerScopeField('shared'), (error) => {
    assert.ok(error instanceof PlatformError);
    return error.code === 'INTEGRATION_SHARED_SCOPE_INVALID';
  });
});

test('widening in place is detected; narrowing and keeping are allowed', () => {
  assert.equal(isSharedScopeWidening('none', 'project'), true);
  assert.equal(isSharedScopeWidening('project', 'organization'), true);
  assert.equal(isSharedScopeWidening('organization', 'project'), false);
  assert.equal(isSharedScopeWidening('project', 'project'), false);
  assert.equal(guardSharedScopeChange('organization', 'project'), 'project');
  assert.throws(() => guardSharedScopeChange('project', 'organization'), (error) => {
    assert.ok(error instanceof PlatformError);
    return error.code === 'INTEGRATION_SHARED_SCOPE_WIDENING';
  });
});
