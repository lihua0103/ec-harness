import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildFieldDictionary, extractRules, comparePage } from './dvp-round-comparison.mjs'

const cols = ['FormOID', 'Form Name', 'FieldOID', 'PreText', 'IsRequired']
const fixtures = [['LAB', '实验室', 'LBRES', '结果', 'Yes'], ['VS', '生命体征', 'VSRES', '结果', 'Yes']]
const dictOf = rows => buildFieldDictionary(new Map([['Field Edit Checks', [cols, ...rows]]]))
test('F22 duplicate labels use form scope in either order and preserve visit semantics', () => {
  for (const records of [fixtures, [...fixtures].reverse()]) {
    const dict = dictOf(records)
    const rules = (target, visit = 'W4', form = '实验室') => extractRules([
      ['Form Name', 'Visit(s) Applied To', 'Query Targeted Field', 'Logic'],
      [form, visit, target, 'x = 1'],
    ], 'EditChecks', dict).rules
    const compare = (target, visit) => comparePage('EditChecks', rules('结果'), rules(target, visit))
    assert.equal(compare('LBRES').matched, 1)
    assert.equal(compare('VSRES').matched, 0)
    assert.equal(compare('VS.VSRES').matched, 0)
    assert.equal(compare('LBRES', 'W8').detail.dimensions.VISIT_MISMATCH, 2)
    const ambiguous = rules('结果', 'W4', '')
    assert.equal(comparePage('EditChecks', ambiguous, ambiguous).matched, 0)
  }
})
test('F22 a required flag change counts separately from structural coverage', () => {
  const dict = dictOf(fixtures)
  const rules = required => extractRules([cols, ['LAB', '实验室', 'LBRES', '结果', required]], 'FieldEditChecks', dict).rules
  const result = comparePage('FieldEditChecks', rules('Yes'), rules('No'))
  assert.equal(result.matched, 0)
  assert.equal(result.coverage.covered, 1)
  assert.equal(result.detail.dimensions.REQUIRED_MISMATCH, 2)
})
