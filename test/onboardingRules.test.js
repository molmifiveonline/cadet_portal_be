const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildChecklistUpdate, describeChecklist, selectChecklistDocuments, validateDocumentIds,
} = require('../src/services/onboardingRules');

const emptyChecklist = {
  document_checklist: [
    { id: 'passport', name: 'Passport', verified: false },
    { id: 'medical', name: 'Medical Certificate', verified: false },
  ],
  final_clearance: 0,
};

test('keeps unchanged checklist values and applies a boolean update', () => {
  const result = buildChecklistUpdate(emptyChecklist, { passport: true });

  assert.deepEqual(result.document_checklist.map(({ verified }) => verified), [true, false]);
  assert.equal(result.completed_checks, 1);
  assert.equal(result.total_checks, 3);
  assert.equal(result.final_clearance, 0);
});

test('accepts explicit zero without treating it as true', () => {
  const result = buildChecklistUpdate(
    { document_checklist: JSON.stringify([{ id: 'passport', name: 'Passport', verified: 1 }]), final_clearance: 0 },
    { passport: '0' },
  );

  assert.equal(result.document_checklist[0].verified, false);
});

test('blocks Final Clearance until the assigned documents are verified', () => {
  assert.throws(
    () => buildChecklistUpdate(emptyChecklist, { final_clearance: true }),
    /Verify all selected documents/,
  );
});

test('allows Final Clearance after the two selected documents are verified', () => {
  const result = buildChecklistUpdate(
    emptyChecklist,
    { passport: true, medical: true, final_clearance: true },
  );

  assert.equal(result.completed_checks, 3);
  assert.equal(result.total_checks, 3);
  assert.equal(result.final_clearance, 1);
});

test('rejects ambiguous check values and checks outside the assigned list', () => {
  assert.throws(
    () => buildChecklistUpdate(emptyChecklist, { medical: 'yes' }),
    /must be true or false/,
  );
  assert.throws(() => buildChecklistUpdate(emptyChecklist, { visa: true }), /Only documents chosen/);
});

test('requires a saved selection and supports an explicitly empty checklist', () => {
  assert.equal(describeChecklist(null, 0).total_checks, 0);
  assert.throws(() => buildChecklistUpdate({ document_checklist: null }, { final_clearance: true }), /Choose the required documents/);
  assert.equal(buildChecklistUpdate({ document_checklist: [] }, { final_clearance: true }).completed_checks, 1);
});

test('retains assigned names and verification while adding active documents', () => {
  const current = [{ id: 'passport', name: 'Passport', verified: true }];
  const available = [
    { id: 'passport', name: 'Renamed', is_active: 0 },
    { id: 'visa', name: 'Visa', is_active: 1 },
    { id: 'removed', name: 'Removed', is_active: 0 },
  ];
  assert.deepEqual(selectChecklistDocuments(current, ['passport', 'visa'], available), [
    ...current,
    { id: 'visa', name: 'Visa', verified: false },
  ]);
  assert.throws(() => selectChecklistDocuments(current, ['removed'], available), /no longer active/);
  assert.throws(() => validateDocumentIds(['passport', 'passport']), /Select each document once/);
});
