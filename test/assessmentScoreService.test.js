const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getAssessmentScore,
  normalizeOptionalScore,
} = require('../src/services/assessmentScoreService');

test('empty optional CES Attempt 2 is normalized to null', () => {
  assert.equal(normalizeOptionalScore(''), null);
  assert.equal(normalizeOptionalScore('   '), null);
});

test('CES Attempt 1 is used when Attempt 2 is empty', () => {
  assert.equal(getAssessmentScore({ ces_test: '72.5', ces_test_2: '' }), 72.5);
});

test('CES Attempt 2 replaces Attempt 1 when entered', () => {
  assert.equal(getAssessmentScore({ ces_test: '72.5', ces_test_2: '81', english_test: '5', essay_writing_mark: '6' }), 92);
});

test('a valid zero in CES Attempt 2 replaces Attempt 1', () => {
  assert.equal(getAssessmentScore({ ces_test: '72.5', ces_test_2: '0' }), 0);
});

test('sums the saved components and leaves an entirely blank score unset', () => {
  assert.equal(getAssessmentScore({ ces_test: '7', english_test: '5', essay_writing_mark: '6.00' }), 18);
  assert.equal(getAssessmentScore({ english_test: null, essay_writing_mark: '' }), null);
});
